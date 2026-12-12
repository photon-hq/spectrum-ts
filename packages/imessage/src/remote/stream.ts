import { randomUUID } from "node:crypto";
import {
  type AdvancedIMessage,
  type CatchUpEvent,
  type GroupEvent,
  type MessageEvent,
  type PollEvent,
  type SingleServiceAddressInfo,
  ValidationError,
} from "@photon-ai/advanced-imessage/grpc";
import { sanitizePhone } from "@photon-ai/otel";
import {
  type CursorStore,
  type ManagedStream,
  mergeStreams,
  type ProjectData,
} from "@spectrum-ts/core";
import {
  type CloseableAsyncIterable,
  createLogger,
  createStreamGroup,
  errorAttrs,
  type ResumableStreamItem,
  resumableOrderedStream,
} from "@spectrum-ts/core/authoring";
import { getCloudRecover } from "../auth";
import { getMessageCache, getPollCache, type PollCache } from "../cache";
import { addLineObserver, lineKey } from "../lines";
import {
  type IMessageCursorGapHandler,
  type IMessageHeartbeat,
  type IMessageHeartbeatHandler,
  type IMessageMessage,
  type RemoteClient,
  SHARED_PHONE,
} from "../types";
import { isSharedMode } from "./client";
import {
  type ContactShareTracker,
  getContactShareTracker,
} from "./contact-share";
import {
  createLineWatermark,
  cursorStreamOptions,
  type IMessageCursorOptions,
  type LineWatermark,
  toResumeAfter,
} from "./cursor";
import {
  groupEventActor,
  groupEventMessageId,
  toGroupEventMessages,
} from "./group-events";
import { toInboundMessages } from "./inbound";
import { cachePollEvent, toPollDeltaMessages } from "./polls";
import type { ProfileSyncGate } from "./profile-sync-gate";
import { toReactionMessages } from "./reactions";
import { readReceiptMessageId, toReadReceiptMessages } from "./read-receipts";

// The proxy rejects an unknown/pruned resume cursor with INVALID_ARGUMENT,
// which the client surfaces as ValidationError — the only ValidationError the
// catch-up RPC produces (ENG-1566).
const isCursorRejectedIMessageError = (error: unknown): boolean =>
  error instanceof ValidationError;

const streamLabel = (
  kind: "messages" | "polls" | "groups",
  phone: string
): string =>
  `imessage.${kind}:${phone === SHARED_PHONE ? phone : sanitizePhone(phone)}`;

// The acting party's identity, without the `isFromMe` half. Split out because
// `message.read`'s `isFromMe` is undocumented and most plausibly describes the
// *underlying message* — ours, for a genuine receipt — so trusting it there
// would suppress every receipt worth surfacing. Vacuous in shared mode: the
// sentinel never matches a real address.
const isActorCurrentAccount = (
  actor: SingleServiceAddressInfo | undefined,
  phone: string
): boolean =>
  phone !== SHARED_PHONE &&
  actor?.address !== undefined &&
  actor.address === phone;

const isEventFromCurrentAccount = (
  event: Pick<MessageEvent | PollEvent | GroupEvent, "actor" | "isFromMe">,
  phone: string
): boolean => event.isFromMe || isActorCurrentAccount(event.actor, phone);

const streamLog = createLogger("spectrum.imessage.stream");

// Mapping does RPC work (message/attachment rebuilds), so its errors split
// two ways. Client errors marked `retryable` are transient (network blip,
// gateway restart): rethrow so resumableOrderedStream refetches the event
// via catch-up and the message is delivered late rather than lost.
const isRetryableMappingError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { retryable?: unknown }).retryable === true;

// Everything else is deterministic (schema/shape throws, non-retryable
// client errors) and must not wedge the stream: retrying would refetch the
// same poison event forever and the cursor would never advance. Convert the
// throw into an empty skip item — the same shape the isFromMe skips use —
// so the cursor moves past the event.
const skipUnmappable = async <T>(
  label: string,
  cursor: string,
  map: () => Promise<ResumableStreamItem<T>>
): Promise<ResumableStreamItem<T>> => {
  try {
    return await map();
  } catch (error) {
    if (isRetryableMappingError(error)) {
      throw error;
    }
    streamLog.warn(
      "skipping unmappable imessage event",
      {
        "spectrum.imessage.stream": label,
        "spectrum.imessage.cursor": cursor,
        ...errorAttrs(error),
      },
      error instanceof Error ? error : undefined
    );
    return { cursor, id: `unmappable:${cursor}`, values: [] };
  }
};

/**
 * Side effect fired when a non-self `message.received` event is converted.
 * Receives the `chatGuid` of the inbound message. Implementations must be
 * synchronous and never throw — typical use is fire-and-forget cache lookup
 * + background API call.
 */
type OnInboundMessage = (chatGuid: string) => void;

const toMessageItem = async (
  client: AdvancedIMessage,
  event: MessageEvent,
  phone: string,
  cursor: string,
  onInbound?: OnInboundMessage
): Promise<ResumableStreamItem<IMessageMessage>> => {
  if (event.type === "message.received") {
    if (event.message.isFromMe) {
      return { cursor, id: event.message.guid, values: [] };
    }

    const cache = getMessageCache(client);
    const values = await toInboundMessages(client, cache, event, phone);

    // After conversion succeeds — an event skipUnmappable discards must not
    // trigger a contact-card share (and burn its 24h dedupe slot) for a
    // message that was never delivered.
    const inboundChatGuid = event.message.chatGuids?.[0];
    if (inboundChatGuid) {
      onInbound?.(inboundChatGuid);
    }

    return { cursor, id: event.message.guid, values };
  }

  if (
    event.type === "message.reactionAdded" ||
    event.type === "message.reactionRemoved"
  ) {
    if (isEventFromCurrentAccount(event, phone)) {
      return {
        cursor,
        id: `${event.messageGuid}:reaction:${event.sequence}`,
        values: [],
      };
    }

    const cache = getMessageCache(client);
    return {
      cursor,
      id: `${event.messageGuid}:reaction:${event.sequence}`,
      values: await toReactionMessages(client, cache, event, phone),
    };
  }

  if (event.type === "message.read") {
    const id = readReceiptMessageId(event);
    // Logged before any filtering: if this never fires, the upstream stream is
    // not delivering `message.read` at all and nothing downstream can be at
    // fault. Every drop below logs its own reason.
    streamLog.debug("received a read event", {
      "spectrum.imessage.read.message_guid": event.messageGuid,
      "spectrum.imessage.read.sequence": event.sequence,
      "spectrum.imessage.read.chat_guid": event.chatGuid,
      "spectrum.imessage.read.actor": event.actor?.address
        ? sanitizePhone(event.actor.address)
        : "none",
      "spectrum.imessage.read.is_from_me": event.isFromMe,
      "spectrum.imessage.read.line": phone,
    });
    // No actor-based self-check here, unlike reactions. Verified against a
    // live line: on this arm `actor` is *our own* line's address even when the
    // peer is the one who read, so `isEventFromCurrentAccount` (or its actor
    // half) would suppress every genuine receipt. `isFromMe` is no better —
    // it came back `false` for a peer read, the opposite of the reaction arm.
    //
    // Self-suppression is instead carried entirely by `toReadReceiptMessages`,
    // which requires the resolved target to be one of *our* outbound messages.
    // That holds regardless of what `actor`/`isFromMe` mean: our own
    // `chats.markRead()` marks *their* inbound messages, so its echo resolves
    // to an inbound target and is dropped.
    const cache = getMessageCache(client);
    return {
      cursor,
      id,
      values: await toReadReceiptMessages(client, cache, event, phone),
    };
  }

  // Consumed for the cursor but not surfaced (edits, unsends, and sticker
  // placements). Logged so "the stream is alive but this
  // event type never arrives" is distinguishable from "the stream is dead".
  streamLog.debug("message event consumed without mapping", {
    "spectrum.imessage.event_type": event.type,
    "spectrum.imessage.sequence": event.sequence,
  });

  return {
    cursor,
    id: `${event.type}:${"messageGuid" in event ? event.messageGuid : "unknown"}:${event.sequence}`,
    values: [],
  };
};

const toPollItem = async (
  client: AdvancedIMessage,
  pollCache: PollCache,
  event: PollEvent,
  phone: string,
  cursor: string
): Promise<ResumableStreamItem<IMessageMessage>> => {
  if (isEventFromCurrentAccount(event, phone)) {
    cachePollEvent(pollCache, event);
    return {
      cursor,
      id: `${event.pollMessageGuid}:poll:${event.sequence}`,
      values: [],
    };
  }

  return {
    cursor,
    id: `${event.pollMessageGuid}:poll:${event.sequence}`,
    values: await toPollDeltaMessages(client, pollCache, event, phone),
  };
};

const toGroupItem = async (
  client: AdvancedIMessage,
  event: GroupEvent,
  phone: string,
  cursor: string
): Promise<ResumableStreamItem<IMessageMessage>> => {
  const id = groupEventMessageId(event);
  // Self-check against the acting party — for a leave that is the leaver
  // (`event.actor` is often absent there), so the agent's own departure via
  // `space.leave()` doesn't echo back as an inbound event.
  const actor = groupEventActor(event);
  if (isEventFromCurrentAccount({ actor, isFromMe: event.isFromMe }, phone)) {
    return { cursor, id, values: [] };
  }

  return {
    cursor,
    id,
    values: await toGroupEventMessages(client, event, phone),
  };
};

type CatchUpCompleteEvent = Extract<CatchUpEvent, { type: "catchup.complete" }>;

const toCatchUpCompleteItem = (
  event: CatchUpCompleteEvent
): ResumableStreamItem<IMessageMessage> => ({
  // Never persist cursor "0" for an empty line — CatchUpEvents(0) replays the
  // entire retained event log.
  cursor: event.headSequence > 0 ? String(event.headSequence) : undefined,
  id: `${event.type}:${event.headSequence}`,
  values: [],
});

type MessageCatchUpEvent = MessageEvent | CatchUpCompleteEvent;
type PollCatchUpEvent = PollEvent | CatchUpCompleteEvent;
type GroupCatchUpEvent = GroupEvent | CatchUpCompleteEvent;

const eventDiagnosticAttrs = (
  event: MessageEvent | PollEvent | GroupEvent | CatchUpCompleteEvent
) => ({
  "spectrum.stream.event_cursor": String(
    event.type === "catchup.complete" ? event.headSequence : event.sequence
  ),
  "spectrum.stream.event_cursor_kind":
    event.type === "catchup.complete" ? "catch-up-head" : "event",
  "spectrum.stream.event_type": event.type,
});

const isMessageEvent = (event: CatchUpEvent): event is MessageEvent =>
  event.type.startsWith("message.");

const isPollEvent = (event: CatchUpEvent): event is PollEvent =>
  event.type === "poll.changed";

const isGroupEvent = (event: CatchUpEvent): event is GroupEvent =>
  event.type === "group.changed";

const catchUpEvents = <T extends MessageEvent | PollEvent | GroupEvent>(
  client: AdvancedIMessage,
  cursor: string,
  isWanted: (event: CatchUpEvent) => event is T
): CloseableAsyncIterable<T | CatchUpCompleteEvent> => {
  let activeSource: CloseableAsyncIterable<CatchUpEvent> | undefined;
  const close = async (): Promise<void> => {
    await activeSource?.close?.();
  };
  const generator = (async function* () {
    const since = toResumeAfter(cursor);
    if (since === undefined) {
      return;
    }
    const source = client.events.catchUp(
      since
    ) as CloseableAsyncIterable<CatchUpEvent>;
    activeSource = source;
    try {
      for await (const event of source) {
        if (event.type === "catchup.complete") {
          yield event;
          return;
        }
        if (isWanted(event)) {
          yield event;
        }
      }
    } finally {
      await close();
    }
  })();
  return Object.assign(generator, { close });
};

async function* afterCursor(
  stream: CloseableAsyncIterable<MessageEvent | PollEvent | GroupEvent>,
  cursor: string | undefined,
  close: () => Promise<void>
): AsyncGenerator<MessageEvent | PollEvent | GroupEvent> {
  const resumeAfter = toResumeAfter(cursor);
  try {
    for await (const event of stream) {
      if (resumeAfter !== undefined && event.sequence <= resumeAfter) {
        continue;
      }
      yield event;
    }
  } finally {
    await close();
  }
}

interface SubscriptionContext {
  cursorStore: CursorStore | undefined;
  lineId: string;
  onCursorGap: IMessageCursorGapHandler | undefined;
  onHeartbeat: IMessageHeartbeatHandler | undefined;
  phone: string;
  projectId: string | undefined;
  watermark: LineWatermark | undefined;
}

const reportHeartbeatError = (error: unknown): void => {
  streamLog.warn(
    "imessage heartbeat observer failed",
    errorAttrs(error),
    error instanceof Error ? error : undefined
  );
};

const subscribeWithHeartbeat = <
  T extends MessageEvent | PollEvent | GroupEvent,
>(
  resource: {
    subscribeEvents(filter?: {
      onHeartbeat?: () => void;
    }): CloseableAsyncIterable<T>;
  },
  stream: IMessageHeartbeat["stream"],
  cursor: string | undefined,
  context: SubscriptionContext
): CloseableAsyncIterable<T> => {
  let active = false;
  const subscriptionId = randomUUID();
  const onHeartbeat = (): void => {
    if (!(active && context.onHeartbeat)) {
      return;
    }
    try {
      Promise.resolve(
        context.onHeartbeat({
          provider: "imessage",
          projectId: context.projectId,
          lineId: context.lineId,
          phone: context.phone,
          stream,
          subscriptionId,
          receivedAt: Date.now(),
        })
      ).catch(reportHeartbeatError);
    } catch (error) {
      reportHeartbeatError(error);
    }
  };
  const source = context.onHeartbeat
    ? resource.subscribeEvents({ onHeartbeat })
    : resource.subscribeEvents();
  active = true;
  const close = async (): Promise<void> => {
    active = false;
    await source.close?.();
  };
  return Object.assign(
    afterCursor(source, cursor, close) as AsyncGenerator<T>,
    {
      close,
      diagnosticAttrs: Object.freeze({
        provider: "imessage",
        projectId: context.projectId,
        lineId: context.lineId,
        stream,
        subscriptionId,
      }),
    }
  );
};

const messageStream = (
  client: AdvancedIMessage,
  phone: string,
  context: SubscriptionContext,
  onInbound?: OnInboundMessage,
  recover?: () => Promise<void>
): ManagedStream<IMessageMessage> =>
  resumableOrderedStream<MessageEvent, MessageCatchUpEvent, IMessageMessage>({
    ...cursorStreamOptions("messages", context),
    eventDiagnosticAttrs,
    fetchMissed: (cursor) => catchUpEvents(client, cursor, isMessageEvent),
    isCursorRejectedError: isCursorRejectedIMessageError,
    label: streamLabel("messages", phone),
    recover,
    processLive: (event) =>
      skipUnmappable(
        streamLabel("messages", phone),
        String(event.sequence),
        () =>
          toMessageItem(client, event, phone, String(event.sequence), onInbound)
      ),
    processMissed: (event) =>
      event.type === "catchup.complete"
        ? Promise.resolve(toCatchUpCompleteItem(event))
        : skipUnmappable(
            streamLabel("messages", phone),
            String(event.sequence),
            () =>
              toMessageItem(
                client,
                event,
                phone,
                String(event.sequence),
                onInbound
              )
          ),
    subscribeLive: (cursor) =>
      subscribeWithHeartbeat(client.messages, "messages", cursor, context),
  });

const pollStream = (
  client: AdvancedIMessage,
  pollCache: PollCache,
  phone: string,
  context: SubscriptionContext,
  recover?: () => Promise<void>
): ManagedStream<IMessageMessage> =>
  resumableOrderedStream<PollEvent, PollCatchUpEvent, IMessageMessage>({
    ...cursorStreamOptions("polls", context),
    eventDiagnosticAttrs,
    fetchMissed: (cursor) => catchUpEvents(client, cursor, isPollEvent),
    isCursorRejectedError: isCursorRejectedIMessageError,
    label: streamLabel("polls", phone),
    recover,
    processLive: (event) =>
      skipUnmappable(streamLabel("polls", phone), String(event.sequence), () =>
        toPollItem(client, pollCache, event, phone, String(event.sequence))
      ),
    processMissed: (event) =>
      event.type === "catchup.complete"
        ? Promise.resolve(toCatchUpCompleteItem(event))
        : skipUnmappable(
            streamLabel("polls", phone),
            String(event.sequence),
            () =>
              toPollItem(
                client,
                pollCache,
                event,
                phone,
                String(event.sequence)
              )
          ),
    subscribeLive: (cursor) =>
      subscribeWithHeartbeat(client.polls, "polls", cursor, context),
  });

const groupStream = (
  client: AdvancedIMessage,
  phone: string,
  context: SubscriptionContext,
  recover?: () => Promise<void>
): ManagedStream<IMessageMessage> =>
  resumableOrderedStream<GroupEvent, GroupCatchUpEvent, IMessageMessage>({
    ...cursorStreamOptions("groups", context),
    eventDiagnosticAttrs,
    fetchMissed: (cursor) => catchUpEvents(client, cursor, isGroupEvent),
    isCursorRejectedError: isCursorRejectedIMessageError,
    label: streamLabel("groups", phone),
    recover,
    processLive: (event) =>
      skipUnmappable(streamLabel("groups", phone), String(event.sequence), () =>
        toGroupItem(client, event, phone, String(event.sequence))
      ),
    processMissed: (event) =>
      event.type === "catchup.complete"
        ? Promise.resolve(toCatchUpCompleteItem(event))
        : skipUnmappable(
            streamLabel("groups", phone),
            String(event.sequence),
            () => toGroupItem(client, event, phone, String(event.sequence))
          ),
    subscribeLive: (cursor) =>
      subscribeWithHeartbeat(client.groups, "groups", cursor, context),
  });

const clientStream = (
  client: AdvancedIMessage,
  pollCache: PollCache,
  phone: string,
  includeGroupEvents: boolean,
  context: SubscriptionContext,
  onInbound?: OnInboundMessage,
  recover?: () => Promise<void>
): ManagedStream<IMessageMessage> => {
  const streams: ManagedStream<IMessageMessage>[] = [
    messageStream(client, phone, context, onInbound, recover),
    pollStream(client, pollCache, phone, context, recover),
  ];

  if (includeGroupEvents) {
    streams.push(groupStream(client, phone, context, recover));
  }

  const merged = mergeStreams(streams);
  const watermark = context.watermark;
  if (!watermark) {
    return merged;
  }
  const closeMerged = merged.close.bind(merged);
  return Object.assign(merged, {
    close: async (): Promise<void> => {
      watermark.dispose();
      await closeMerged();
    },
  });
};

const shareWhenProfileSynced = (
  tracker: ContactShareTracker,
  gate: ProfileSyncGate,
  chatGuid: string
): void => {
  // The existing 24-hour Line + chat dedupe must run before the project-level
  // Cloud gate. Repeat inbound messages therefore stay entirely local.
  if (tracker.hasRecentlyShared(chatGuid)) {
    return;
  }

  gate
    .isEnabled()
    .then((enabled) => {
      if (enabled) {
        // Multiple messages may have awaited the same coalesced gate refresh.
        // maybeShare sets its cache synchronously, so only the first continues
        // to the RPC.
        tracker.maybeShare(chatGuid);
      }
    })
    .catch((error: unknown) => {
      // ProfileSyncGate handles expected Cloud failures and returns false.
      // Keep this boundary defensive so a faulty gate can never break inbound
      // message processing or create an unhandled rejection.
      streamLog.warn(
        "profile sync gate failed; skipping automatic contact sharing",
        errorAttrs(error),
        error instanceof Error ? error : undefined
      );
    });
};

const contactShareHandler = (
  tracker: ContactShareTracker,
  profileSyncGate?: ProfileSyncGate | undefined
): OnInboundMessage =>
  profileSyncGate
    ? (chatGuid) => shareWhenProfileSynced(tracker, profileSyncGate, chatGuid)
    : (chatGuid) => tracker.maybeShare(chatGuid);

export const messages = (
  clients: RemoteClient[],
  projectConfig?: ProjectData | undefined,
  profileSyncGate?: ProfileSyncGate | undefined,
  onHeartbeat?: IMessageHeartbeatHandler,
  cursorOptions?: IMessageCursorOptions
): ManagedStream<IMessageMessage> => {
  const pollCache = getPollCache(clients);
  // Direct callers retain the initialization-snapshot behavior. Cloud-backed
  // Spectrum clients also provide a refreshable project-level gate, checked
  // only after the 24h per-Line/chat tracker says a share is eligible.
  const staticShareEnabled = projectConfig?.profile?.imessageSynced === true;
  // Cloud clients can re-mint a rejected token; explicit/static-token clients
  // return undefined (nothing to refresh). Shared across this client array's
  // streams so the message + poll loops coalesce onto one re-mint.
  const recover = getCloudRecover(clients);
  const shared = isSharedMode(clients);
  // Frozen for the life of the stream, which is correct: only a shared array
  // makes this false, and a shared array never reconciles.
  const includeGroupEvents = !shared;

  const build = (entry: RemoteClient) => (): ManagedStream<IMessageMessage> => {
    const tracker =
      staticShareEnabled || profileSyncGate
        ? getContactShareTracker(entry.client)
        : undefined;
    const watermark = cursorOptions?.cursorStore
      ? createLineWatermark()
      : undefined;
    return clientStream(
      entry.client,
      pollCache,
      entry.phone,
      includeGroupEvents,
      {
        cursorStore: cursorOptions?.cursorStore,
        onCursorGap: cursorOptions?.onCursorGap,
        onHeartbeat,
        projectId: projectConfig?.id,
        lineId: lineKey(entry),
        phone: entry.phone,
        watermark,
      },
      tracker ? contactShareHandler(tracker, profileSyncGate) : undefined,
      recover
    );
  };

  // A group rather than `mergeStreams`, because the line set changes underneath
  // us: the cloud token refresh reconciles newly provisioned and deprovisioned
  // lines into the same array, and those have to reach a running stream.
  const group = createStreamGroup<IMessageMessage>({
    label: "imessage.messages",
  });
  for (const entry of clients) {
    group.add(lineKey(entry), build(entry));
  }

  if (shared) {
    return group;
  }

  const disposeObserver = addLineObserver(clients, {
    attach: (entry) => {
      group.add(lineKey(entry), build(entry));
    },
    detach: (entry) => group.remove(lineKey(entry)).then(() => undefined),
  });

  // Drop the observer when the stream closes: it holds this group, and a later
  // reconcile must not keep calling into a group that can no longer emit.
  const closeGroup = group.close.bind(group);
  return Object.assign(group, {
    close: async (): Promise<void> => {
      disposeObserver();
      await closeGroup();
    },
  });
};

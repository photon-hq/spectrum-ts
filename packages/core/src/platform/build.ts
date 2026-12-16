import { createLogger, withSpan } from "@photon-ai/otel";
import {
  type AvatarData,
  type AvatarInput,
  avatar as avatarContent,
} from "../content/avatar";
import { edit as editContent } from "../content/edit";
import { asMarkdown, type Markdown } from "../content/markdown";
import {
  addMember as addMemberContent,
  leaveSpace as leaveSpaceContent,
  type MemberInput,
  removeMember as removeMemberContent,
} from "../content/membership";
import {
  type Reaction,
  reaction as reactionContent,
} from "../content/reaction";
import { read as readContent } from "../content/read";
import { rename as renameContent } from "../content/rename";
import { reply as replyContent } from "../content/reply";
import { resolveContents } from "../content/resolve";
import {
  drainStreamText,
  StreamConsumedError,
  type StreamText,
} from "../content/stream-text";
import { asText } from "../content/text";
import type { BaseContent, Content, ContentInput } from "../content/types";
import { typing as typingContent } from "../content/typing";
import { unsend as unsendContent } from "../content/unsend";
import type { Message } from "../types/message";
import type { SendOptions, Space } from "../types/space";
import type { AgentSender, User } from "../types/user";
import { UnsupportedError } from "../utils/errors";
import { markdownToPlainText } from "../utils/markdown";
import type { Store } from "../utils/store";
import { contentAttrs } from "../utils/telemetry";
import type {
  AnyPlatformDef,
  PlatformWiseActionKey,
  ProviderMessageRecord,
  ProviderUserRecord,
} from "./types";

const platformLog = createLogger("spectrum.platform");

export type { ProviderMessageRecord } from "./types";

// Built-in content types whose provider `send` may return `void`/no id
// because they're side-effects (typing indicator, edit, unsend), not new
// messages. Reactions are NOT fire-and-forget: providers must return a
// record so the caller gets a reaction Message back as an unsend handle.
// Provider-only content types opt into fire-and-forget semantics by setting
// `__fireAndForget: true` on the content value — see `isFireAndForget`
// below — so the framework doesn't need to know their `type` literal.
const FIRE_AND_FORGET_TYPES: ReadonlySet<string> = new Set([
  "typing",
  "edit",
  "rename",
  "avatar",
  "addMember",
  "removeMember",
  "leaveSpace",
  "unsend",
  "read",
]);

const isFireAndForget = (item: Content): boolean =>
  FIRE_AND_FORGET_TYPES.has(item.type) ||
  (item as { __fireAndForget?: unknown }).__fireAndForget === true;

// Reserved keys on `Space` — platform-defined `space.actions` entries with
// these names are skipped at runtime (with a warning) so the universal sugar
// (`send`, `edit`, `startTyping`, …) always wins. The same names are excluded
// from `SpaceActionMethods<Def>` at the type level.
const RESERVED_SPACE_KEYS: ReadonlySet<string> = new Set([
  "__platform",
  "id",
  "send",
  "edit",
  "unsend",
  "read",
  "getMessage",
  "getMembers",
  "getAvatar",
  "getDisplayName",
  "rename",
  "avatar",
  "add",
  "remove",
  "leave",
  "startTyping",
  "stopTyping",
  "responding",
]);

// Framework-known action keys with default behavior. Used by `define.ts` to
// distinguish platform-wise overrides from platform-specific extensions, and
// to wire the same set onto every `PlatformInstance` regardless of override
// status. The runtime list must stay in sync with `PlatformWiseActions` in
// `types.ts` — the typed `satisfies` here catches typos at the element level
// but not omissions (a key missing here silently never reaches the
// instance); the platform-wise-reads tests pin the wiring.
export const PLATFORM_WISE_ACTION_KEYS: ReadonlySet<PlatformWiseActionKey> =
  new Set([
    "getMessage",
    "getMembers",
    "getAvatar",
    "getDisplayName",
  ] satisfies readonly PlatformWiseActionKey[]);

// Reserved keys on `Message` — platform-defined `message.actions` entries
// with these names are skipped at runtime (with a warning) so the universal
// sugar (`react`, `reply`, `edit`, …) always wins. The same names are
// excluded from `MessageActionMethods<Def>` at the type level.
const RESERVED_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  "content",
  "direction",
  "edit",
  "id",
  "platform",
  "react",
  "read",
  "reply",
  "sender",
  "space",
  "timestamp",
  "unsend",
]);

const scopeLabel = (scope: "space" | "message" | "instance"): string => {
  if (scope === "space") {
    return "Space";
  }
  if (scope === "message") {
    return "Message";
  }
  return "PlatformInstance";
};

export const warnReservedAction = (
  scope: "space" | "message" | "instance",
  name: string,
  platform: string
) => {
  platformLog.warn(
    `${platform} declared ${scope} action "${name}" which collides with a reserved ${scopeLabel(scope)} key; skipping.`,
    {
      "spectrum.provider": platform,
      "spectrum.reserved.scope": scope,
      "spectrum.reserved.action": name,
    }
  );
};

const warnUnsupported = (err: UnsupportedError, fallbackPlatform: string) => {
  const platform = err.platform ?? fallbackPlatform;
  const subject =
    err.kind === "content"
      ? `content type "${err.contentType ?? "unknown"}"`
      : `action "${err.action ?? "unknown"}"`;
  const detail = err.detail ? `: ${err.detail}` : "";
  platformLog.warn(
    `${platform} does not support ${subject}${detail}; skipping.`,
    {
      "spectrum.provider": platform,
      "spectrum.unsupported.kind": err.kind,
      "spectrum.unsupported.content_type": err.contentType,
      "spectrum.unsupported.action": err.action,
    }
  );
};

const contentPlatform = (content: Content): string | undefined => {
  const platform = (content as { __platform?: unknown }).__platform;
  return typeof platform === "string" ? platform : undefined;
};

const findUnsupportedPlatformContent = (
  content: Content,
  platform: string
): string | undefined => {
  const scopedPlatform = contentPlatform(content);
  if (scopedPlatform && scopedPlatform !== platform) {
    return scopedPlatform;
  }

  if (content.type === "reply" || content.type === "edit") {
    return findUnsupportedPlatformContent(content.content, platform);
  }

  if (content.type !== "group") {
    return;
  }

  for (const item of content.items) {
    const nested = (item as { content?: unknown }).content;
    if (typeof nested !== "object" || nested === null || !("type" in nested)) {
      continue;
    }
    const unsupported = findUnsupportedPlatformContent(
      nested as Content,
      platform
    );
    if (unsupported) {
      return unsupported;
    }
  }
};

const unsupportedPlatformContentError = (
  content: Content,
  platform: string
): UnsupportedError | undefined => {
  const requiredPlatform = findUnsupportedPlatformContent(content, platform);
  if (!requiredPlatform) {
    return;
  }
  return UnsupportedError.content(
    content.type,
    platform,
    `requires ${requiredPlatform}`
  );
};

// Locate the stream a send carries, if any. A stream appears either as the
// top-level content or wrapped one level deep in `reply`/`edit` (the only
// wrappers whose inner content can be a `streamText`).
const findStreamText = (item: Content): StreamText | undefined => {
  if (item.type === "streamText") {
    return item;
  }
  if (
    (item.type === "reply" || item.type === "edit") &&
    item.content.type === "streamText"
  ) {
    return item.content;
  }
  return;
};

// Rewrite a stream-bearing content as its accumulated text — `markdown` when
// the stream was marked `format: "markdown"`, plain `text` otherwise —
// preserving a `reply`/`edit` wrapper so the fallback send keeps its target.
const replaceStreamText = (
  item: Content,
  source: StreamText,
  full: string
): Content => {
  const inner = source.format === "markdown" ? asMarkdown(full) : asText(full);
  if (item.type === "reply" || item.type === "edit") {
    return { ...item, content: inner };
  }
  return inner;
};

// `undefined` when the markdown renders to empty plain text (e.g. an
// HTML-comment-only source) — there is nothing sensible to send.
const downgradeMarkdown = (md: Markdown): BaseContent | undefined => {
  const plain = markdownToPlainText(md.markdown);
  return plain ? asText(plain) : undefined;
};

// Rewrite markdown-bearing content as readable plain text, preserving
// `reply`/`edit` wrappers and `group` structure. Returns `item` itself
// (reference-equal) when there is nothing to downgrade. Group items are
// scanned here but deliberately not in `findStreamText`: a markdown caption
// in an album downgrades to text meaningfully, while a live stream inside a
// multipart bubble has no sensible downgrade.
const replaceMarkdown = (item: Content): Content => {
  if (item.type === "markdown") {
    return downgradeMarkdown(item) ?? item;
  }
  if (
    (item.type === "reply" || item.type === "edit") &&
    item.content.type === "markdown"
  ) {
    const downgraded = downgradeMarkdown(item.content);
    return downgraded ? { ...item, content: downgraded } : item;
  }
  if (item.type === "group") {
    let changed = false;
    const items = item.items.map((member) => {
      if (member.content.type !== "markdown") {
        return member;
      }
      const downgraded = downgradeMarkdown(member.content);
      if (!downgraded) {
        return member;
      }
      changed = true;
      return { ...member, content: downgraded };
    });
    return changed ? { ...item, items } : item;
  }
  return item;
};

type ProviderSend = (
  content: Content
) => Promise<ProviderMessageRecord | undefined>;

// The streamText arm of `sendWithFallbacks`: wait for the rejected stream to
// finish, then re-send the accumulated text — as `markdown` content for a
// markdown-formatted stream, plain `text` otherwise. The re-send goes back
// through `sendWithFallbacks`, so a markdown re-send can downgrade once more
// to plain text on platforms without markdown support. Rethrows the
// provider's original `UnsupportedError` when the stream produced no text or
// was already consumed (a native driver that streamed and then failed).
async function resendDrainedStream(
  send: ProviderSend,
  item: Content,
  source: StreamText,
  platform: string,
  unsupported: UnsupportedError
): Promise<ProviderMessageRecord | undefined> {
  platformLog.info(
    `${platform} does not support streaming text; waiting for the stream to finish to send the full text as one message.`,
    {
      "spectrum.provider": platform,
      "spectrum.stream_text.fallback": true,
    }
  );
  let full: string;
  try {
    full = await drainStreamText(source);
  } catch (drainErr) {
    if (drainErr instanceof StreamConsumedError) {
      // The provider already consumed the stream (a native driver streamed
      // it and then failed) — re-draining is impossible, so surface the
      // original UnsupportedError rather than the consumed-stream error.
      throw unsupported;
    }
    // A genuine stream failure mid-drain propagates as-is.
    throw drainErr;
  }
  if (!full) {
    // The stream ended without any text — nothing to send.
    throw unsupported;
  }
  // Recursion is bounded: the replaced content carries no stream, and the
  // markdown branch does a one-shot send.
  return await sendWithFallbacks(
    send,
    replaceStreamText(item, source, full),
    platform
  );
}

/**
 * Dispatch `content` to the provider, downgrading on platforms that reject it
 * with `UnsupportedError`:
 *
 * - `streamText` (top-level or inside `reply`/`edit`): wait for the stream to
 *   finish and re-send the accumulated text — as `markdown` content for a
 *   markdown-formatted stream, plain `text` otherwise — so `streamText`
 *   works everywhere, just without live updates.
 * - `markdown` (top-level, inside `reply`/`edit`, or a `group` item): re-send
 *   with each markdown occurrence rendered to readable plain text — so
 *   `markdown` works everywhere, just without styling.
 *
 * The two chain rather than compete: a drained markdown stream re-enters this
 * function as `markdown` content and can downgrade once more to plain text.
 * Rethrows the original error when no fallback applies; an `UnsupportedError`
 * from the final fallback send itself propagates too. Both land in the
 * caller's warn-and-skip handling.
 */
async function sendWithFallbacks(
  send: ProviderSend,
  item: Content,
  platform: string
): Promise<ProviderMessageRecord | undefined> {
  try {
    return await send(item);
  } catch (err) {
    if (!(err instanceof UnsupportedError)) {
      throw err;
    }
    const source = findStreamText(item);
    if (source) {
      return await resendDrainedStream(send, item, source, platform, err);
    }
    const downgraded = replaceMarkdown(item);
    if (downgraded === item) {
      throw err;
    }
    platformLog.info(
      `${platform} does not support markdown; sending the content as plain text instead.`,
      {
        "spectrum.provider": platform,
        "spectrum.markdown.fallback": true,
      }
    );
    return await send(downgraded);
  }
}

export type SpaceRef = {
  id: string;
  __platform: string;
} & Record<string, unknown>;

interface BaseBuildParams {
  client: unknown;
  config: unknown;
  content: Content;
  definition: AnyPlatformDef;
  extras: Record<string, unknown>;
  id: string;
  space: Space;
  spaceRef: SpaceRef;
  store: Store;
  timestamp: Date;
}

type BuildInboundParams = BaseBuildParams & {
  direction: "inbound";
  // Optional: inbound system signals (typing indicators, reactions with no
  // `from_handle`) carry no attributable author. buildMessage maps a missing
  // sender to `undefined` on the resulting Message (whose `sender` is `| undefined`).
  sender: ({ id: string } & Record<string, unknown>) | undefined;
};

type BuildOutboundParams = BaseBuildParams & {
  direction: "outbound";
  sender: ({ id: string } & Record<string, unknown>) | undefined;
};

export type BuildMessageParams = BuildInboundParams | BuildOutboundParams;

export interface BuildSpaceParams {
  // Pre-built context object passed to `definition.send`. Sites that dispatch
  // through the send pipeline spread this and add per-call fields (e.g.
  // `content`).
  actionCtx: {
    space: SpaceRef;
    client: unknown;
    config: unknown;
    store: Store;
  };
  client: unknown;
  config: unknown;
  definition: AnyPlatformDef;
  extras: Record<string, unknown>;
  // The inbound message this space was built for, if any. Late-bound because
  // the message is wrapped after its space. Typing sugar targets it so
  // platforms that anchor typing on a message (WhatsApp) work without state.
  inboundMessage?: () => Message | undefined;
  spaceRef: SpaceRef;
  store: Store;
}

// Raw provider message fields — everything else on a provider-emitted record
// is platform-specific extras (e.g. `partIndex` for iMessage).
export const providerMessageCoreKeys: ReadonlySet<string> = new Set([
  "content",
  "direction",
  "id",
  "sender",
  "space",
  "timestamp",
]);

export interface WrapContext {
  client: unknown;
  config: unknown;
  definition: AnyPlatformDef;
  space: Space;
  spaceRef: SpaceRef;
  store: Store;
}

const extractExtras = (
  raw: ProviderMessageRecord,
  definition: AnyPlatformDef
): Record<string, unknown> => {
  const entries = Object.entries(raw).filter(
    ([key]) => !providerMessageCoreKeys.has(key)
  );
  const extra = Object.fromEntries(entries);
  return (
    definition.message?.schema ? definition.message.schema.parse(extra) : extra
  ) as Record<string, unknown>;
};

const rawDirection = (
  raw: ProviderMessageRecord
): "inbound" | "outbound" | undefined =>
  raw.direction === "inbound" || raw.direction === "outbound"
    ? raw.direction
    : undefined;

/**
 * Wrap a raw provider message record (and any nested raw targets/items inside
 * its content) into a fully-built `Message`. The same path serves inbound
 * (`messages`, `actions.getMessage`) and outbound (`send`) flows — the only
 * difference is `direction`, which decides whether the resulting Message
 * exposes inbound (`react`/`reply`) or outbound (`edit`) affordances. A raw
 * record can carry its own `direction` when the provider knows better than the
 * wrapping context, which matters for inbound reactions targeting outbound
 * messages.
 * Recursion through `wrapNestedContent` handles reaction/reply targets and
 * group items, which providers return as nested raw records.
 */
export function wrapProviderMessage(
  raw: ProviderMessageRecord,
  ctx: WrapContext,
  direction: "inbound" | "outbound"
): Message {
  const effectiveDirection = rawDirection(raw) ?? direction;
  const wrappedContent = wrapNestedContent(
    raw.content,
    ctx,
    effectiveDirection
  );
  const base = {
    id: raw.id,
    content: wrappedContent,
    timestamp: raw.timestamp ?? new Date(),
    extras: extractExtras(raw, ctx.definition),
    spaceRef: ctx.spaceRef,
    space: ctx.space,
    definition: ctx.definition,
    client: ctx.client,
    config: ctx.config,
    store: ctx.store,
  };
  // `sender` may be absent for inbound system signals that carry no attributable
  // author — e.g. typing indicators, or reactions without a `from_handle`.
  // `Message.sender` is `| undefined` and `buildMessage` maps a missing sender to
  // `undefined`, so senderless inbound is allowed rather than rejected. The
  // branch keeps `direction` a literal so it narrows BuildMessageParams.
  if (effectiveDirection === "inbound") {
    return buildMessage({ ...base, sender: raw.sender, direction: "inbound" });
  }
  return buildMessage({ ...base, sender: raw.sender, direction: "outbound" });
}

const wrapNestedContent = (
  content: Content,
  ctx: WrapContext,
  direction: "inbound" | "outbound"
): Content => {
  if (content.type === "reaction") {
    const target = content.target as unknown;
    if (isRawProviderRecord(target)) {
      // Most providers can only synthesize an inbound target stub for reaction
      // events. Providers that can resolve the real target may set
      // `target.direction`, and wrapProviderMessage will honor it.
      return {
        ...content,
        target: wrapProviderMessage(target, ctx, "inbound"),
      };
    }
    return content;
  }
  if (content.type === "reply") {
    const wrappedInner = wrapNestedContent(
      content.content,
      ctx,
      direction
    ) as typeof content.content;
    const target = content.target as unknown;
    if (isRawProviderRecord(target)) {
      return {
        ...content,
        content: wrappedInner,
        target: wrapProviderMessage(target, ctx, "inbound"),
      };
    }
    return { ...content, content: wrappedInner };
  }
  if (content.type === "edit") {
    const target = content.target as unknown;
    if (isRawProviderRecord(target)) {
      // The target of an edit is always one of *our* outbound messages —
      // the message being rewritten. Wrap as outbound so its `.edit`
      // affordance is available downstream. Defensive parity with the
      // reaction branch above; in practice providers return `undefined`
      // from `send` for edits, so this rarely fires.
      return {
        ...content,
        target: wrapProviderMessage(target, ctx, "outbound"),
      };
    }
    return content;
  }
  if (content.type === "read") {
    const target = content.target as unknown;
    if (isRawProviderRecord(target)) {
      // A read receipt's target is always one of *our* messages — the one the
      // reader just read — so wrap it outbound, same as `edit`, and its
      // `.edit`/`.unsend` affordances stay available downstream. Providers that
      // resolved the real target set `target.direction` and
      // `wrapProviderMessage` honors it; the literal here is the fallback for
      // providers (e.g. the native webhook) that only have a stub.
      //
      // Inert on the outbound path: `read(message)` always targets an
      // already-built Message, which `isRawProviderRecord` rejects.
      return {
        ...content,
        target: wrapProviderMessage(target, ctx, "outbound"),
      };
    }
    return content;
  }
  if (content.type === "group") {
    const items = content.items.map((item) => {
      const raw = item as unknown;
      if (!isRawProviderRecord(raw)) {
        return item;
      }
      return direction === "inbound"
        ? wrapProviderMessage(raw, ctx, "inbound")
        : wrapProviderMessage(raw, ctx, "outbound");
    });
    return { ...content, items };
  }
  return content;
};

const isRawProviderRecord = (v: unknown): v is ProviderMessageRecord => {
  if (typeof v !== "object" || v === null) {
    return false;
  }
  const record = v as Record<string, unknown>;
  // A built Message has `react` and `reply` methods; a raw provider record
  // does not. We use that to distinguish the two when they both satisfy the
  // `isMessage` guard used by Zod custom validators.
  return (
    "id" in record &&
    "content" in record &&
    typeof record.react !== "function" &&
    typeof record.reply !== "function"
  );
};

type SendArg = ContentInput | SendOptions | undefined;

const isSendOptions = (arg: SendArg): arg is SendOptions | undefined =>
  arg === undefined || (typeof arg === "object" && !("build" in arg));

// `send` takes either several content items or one item plus options. The key
// identifies one message, so sharing it across items would make the platform
// drop every item after the first as a duplicate.
const splitSendArgs = (
  args: readonly SendArg[]
): { content: ContentInput[]; options: SendOptions | undefined } => {
  const last = args.at(-1);
  if (args.length === 1 || !isSendOptions(last)) {
    return { content: args as ContentInput[], options: undefined };
  }
  const content = args.slice(0, -1) as ContentInput[];
  // Copied because content resolves asynchronously: a caller that reuses and
  // mutates one options object must not change the id of a send in progress.
  const options = last && { ...last };
  if (options?.clientMessageId === undefined) {
    return { content, options };
  }
  if (content.length > 1) {
    throw new Error(
      "clientMessageId identifies a single message — send one content item per call"
    );
  }
  if (!options.clientMessageId.trim()) {
    throw new Error("clientMessageId must not be blank");
  }
  return { content, options };
};

export function buildSpace(params: BuildSpaceParams): Space {
  const {
    spaceRef,
    extras,
    actionCtx,
    definition,
    client,
    config,
    store,
    inboundMessage,
  } = params;
  // Declared first so inner arrows can reference it after assignment.
  let space: Space;

  async function dispatchSend(
    item: Content,
    options?: SendOptions
  ): Promise<Message<string, AgentSender> | undefined> {
    return withSpan(
      "spectrum.message.send",
      {
        "spectrum.provider": definition.name,
        "spectrum.space.id": (spaceRef as { id?: string }).id,
        "spectrum.message.fire_and_forget": isFireAndForget(item),
        ...contentAttrs(item),
      },
      async () => {
        const platformError = unsupportedPlatformContentError(
          item,
          definition.name
        );
        if (platformError) {
          warnUnsupported(platformError, definition.name);
          return;
        }
        const providerSend: ProviderSend = async (content) =>
          (await definition.send({
            ...actionCtx,
            content,
            ...(options ? { options } : {}),
          })) as ProviderMessageRecord | undefined;
        let raw: ProviderMessageRecord | undefined;
        try {
          raw = await sendWithFallbacks(providerSend, item, definition.name);
        } catch (err) {
          if (err instanceof UnsupportedError) {
            warnUnsupported(err, definition.name);
            return;
          }
          throw err;
        }
        if (!raw?.id) {
          // Typing indicators and edits are fire-and-forget control signals —
          // providers may return `void` from `send` for them. Every other
          // content type (including reactions) must produce a message id.
          if (isFireAndForget(item)) {
            return;
          }
          throw new Error(
            `Platform "${definition.name}" send did not return a message id`
          );
        }
        return wrapProviderMessage(
          raw,
          { client, config, definition, space, spaceRef, store },
          "outbound"
        ) as Message<string, AgentSender>;
      }
    );
  }

  // A typing signal sent on a space that arrived with a message targets that
  // message unless the caller named one, so `space.send(typing())` and the
  // startTyping()/responding() sugar behave the same.
  const withTypingTarget = (item: Content): Content =>
    item.type === "typing" && !item.target
      ? { ...item, target: inboundMessage?.() }
      : item;

  async function sendImpl(
    ...args: [ContentInput, ...SendArg[]]
  ): Promise<
    Message<string, AgentSender> | Message<string, AgentSender>[] | undefined
  > {
    const { content, options } = splitSendArgs(args);
    const resolved = await resolveContents(content);
    const results: Message<string, AgentSender>[] = [];
    for (const item of resolved) {
      const sent = await dispatchSend(withTypingTarget(item), options);
      if (sent) {
        results.push(sent);
      }
    }
    if (content.length === 1) {
      return results[0];
    }
    return results;
  }

  async function getMessageImpl(id: string): Promise<Message | undefined> {
    const getMessage = definition.actions?.getMessage;
    if (!getMessage) {
      // Default behavior when the provider hasn't implemented the
      // platform-wise `getMessage` action: throw `UnsupportedError`. Mirrors
      // the same default the `PlatformInstance` wires for `im.getMessage`.
      throw UnsupportedError.action("getMessage", definition.name);
    }
    return withSpan(
      "spectrum.message.get",
      {
        "spectrum.provider": definition.name,
        "spectrum.space.id": (spaceRef as { id?: string }).id,
        "spectrum.message.id": id,
      },
      async () => {
        const raw = (await getMessage(
          { client, config, store },
          spaceRef,
          id
        )) as ProviderMessageRecord | undefined;
        if (!raw) {
          return;
        }
        return wrapProviderMessage(
          raw,
          { client, config, definition, space, spaceRef, store },
          "inbound"
        );
      }
    );
  }

  async function getMembersImpl(): Promise<User[]> {
    const getMembers = definition.actions?.getMembers;
    if (!getMembers) {
      // Default behavior when the provider hasn't implemented the
      // platform-wise `getMembers` action: throw `UnsupportedError`. Mirrors
      // the same default the `PlatformInstance` wires for `im.getMembers`.
      throw UnsupportedError.action("getMembers", definition.name);
    }
    return withSpan(
      "spectrum.space.members.get",
      {
        "spectrum.provider": definition.name,
        "spectrum.space.id": (spaceRef as { id?: string }).id,
      },
      async () => {
        const raw: unknown = await getMembers(
          { client, config, store },
          spaceRef
        );
        // Guard the provider contract at the JS boundary — a nullish or
        // non-array result would otherwise escape as a raw TypeError from
        // `.map` below.
        if (!Array.isArray(raw)) {
          throw new Error(
            `${definition.name} getMembers() must resolve an array of member records (got ${raw === null ? "null" : typeof raw})`
          );
        }
        const records = raw as readonly ProviderUserRecord[];
        // Reads bypass `wrapProviderMessage`, so the platform tag is applied
        // here — mirrors `buildSenderWithPlatform` for message senders. The
        // `as object` spread drops the record's index signature so the
        // literal stays assignable to `User`; provider extras still ride
        // along at runtime.
        return records.map(
          (member): User => ({
            ...(member as object),
            id: member.id,
            __platform: definition.name,
          })
        );
      }
    );
  }

  async function getAvatarImpl(): Promise<AvatarData | undefined> {
    const getAvatar = definition.actions?.getAvatar;
    if (!getAvatar) {
      // Default behavior when the provider hasn't implemented the
      // platform-wise `getAvatar` action: throw `UnsupportedError`. Mirrors
      // the same default the `PlatformInstance` wires for `im.getAvatar`.
      throw UnsupportedError.action("getAvatar", definition.name);
    }
    return withSpan(
      "spectrum.space.avatar.get",
      {
        "spectrum.provider": definition.name,
        "spectrum.space.id": (spaceRef as { id?: string }).id,
      },
      async () =>
        (await getAvatar({ client, config, store }, spaceRef)) as
          | AvatarData
          | undefined
    );
  }

  async function getDisplayNameImpl(): Promise<string | undefined> {
    const getDisplayName = definition.actions?.getDisplayName;
    if (!getDisplayName) {
      // Default behavior when the provider hasn't implemented the
      // platform-wise `getDisplayName` action: throw `UnsupportedError`.
      // Mirrors the same default the `PlatformInstance` wires for
      // `im.getDisplayName`.
      throw UnsupportedError.action("getDisplayName", definition.name);
    }
    return withSpan(
      "spectrum.space.displayName.get",
      {
        "spectrum.provider": definition.name,
        "spectrum.space.id": (spaceRef as { id?: string }).id,
      },
      async () =>
        (await getDisplayName({ client, config, store }, spaceRef)) as
          | string
          | undefined
    );
  }

  // Platform-defined sugar methods declared via `PlatformDef.space.actions`.
  // Each factory becomes `space.<name>(...args) = space.send(factory(...args))`.
  // Spread order is load-bearing: actions go *after* `extras`/`spaceRef`
  // (so schema fields can't clobber the sugar) and *before* the hardcoded
  // universal sugar (`send`, `edit`, …) so a platform action declared with
  // a reserved name is also overridden at the type level via the
  // `Exclude<…, keyof Space>` in `SpaceActionMethods`.
  const platformActions: Record<string, (...args: unknown[]) => Promise<void>> =
    {};
  const declaredActions = (
    definition.space as {
      actions?: Record<
        string,
        (space: Space, ...args: unknown[]) => Promise<void>
      >;
    }
  ).actions;
  if (declaredActions) {
    for (const [name, factory] of Object.entries(declaredActions)) {
      if (RESERVED_SPACE_KEYS.has(name)) {
        warnReservedAction("space", name, definition.name);
        continue;
      }
      platformActions[name] = async (...args: unknown[]) => {
        await factory(space, ...args);
      };
    }
  }

  space = {
    ...extras,
    ...spaceRef,
    ...platformActions,
    send: sendImpl as Space["send"],
    edit: async (
      message: Message | undefined,
      newContent: ContentInput
    ): Promise<void> => {
      // Sugar for `space.send(edit(newContent, message))`. Edits are
      // fire-and-forget; the (always-undefined) result is discarded. The
      // `edit()` content builder enforces `direction === "outbound"` at the
      // top, so invalid targets fail fast here too.
      await space.send(editContent(newContent, message));
    },
    unsend: async (message: Message | undefined): Promise<void> => {
      // Sugar for `space.send(unsend(message))`. Unsends are fire-and-forget;
      // the (always-undefined) result is discarded. The `unsend()` content
      // builder enforces `direction === "outbound"` at the top, so invalid
      // targets fail fast here too.
      await space.send(unsendContent(message));
    },
    read: async (message: Message): Promise<void> => {
      // Sugar for `space.send(read(message))`. Reads are fire-and-forget;
      // the (always-undefined) result is discarded. The `read()` content
      // builder enforces `direction === "inbound"` at the top, so invalid
      // targets fail fast here too.
      await space.send(readContent(message));
    },
    getMessage: getMessageImpl,
    getMembers: getMembersImpl,
    getAvatar: getAvatarImpl,
    getDisplayName: getDisplayNameImpl,
    rename: async (displayName: string): Promise<void> => {
      // Sugar for `space.send(rename(displayName))`. Fire-and-forget; the
      // (always-undefined) result is discarded. Per-platform support and
      // constraints live in each provider's `send` action.
      await space.send(renameContent(displayName));
    },
    avatar: (async (
      input: AvatarInput,
      options?: { mimeType?: string }
    ): Promise<void> => {
      // Sugar for `space.send(avatar(input, options?))`. Fire-and-forget; the
      // (always-undefined) result is discarded. Per-platform support and
      // constraints live in each provider's `send` action.
      //
      // Branch by input shape so `avatarContent`'s narrow overloads pick the
      // right signature (string | URL vs Buffer + required mimeType) without a
      // cast.
      if (typeof input === "string" || input instanceof URL) {
        await space.send(avatarContent(input, options));
        return;
      }
      if (!options?.mimeType) {
        throw new Error(
          "space.avatar(Buffer) requires options.mimeType — pass { mimeType: '...' }"
        );
      }
      await space.send(avatarContent(input, { mimeType: options.mimeType }));
    }) as Space["avatar"],
    add: async (users: MemberInput): Promise<void> => {
      // Sugar for `space.send(addMember(users))`. Fire-and-forget; the
      // (always-undefined) result is discarded. Per-platform support and
      // constraints live in each provider's `send` action.
      await space.send(addMemberContent(users));
    },
    remove: async (users: MemberInput): Promise<void> => {
      // Sugar for `space.send(removeMember(users))`. Fire-and-forget; the
      // (always-undefined) result is discarded. Per-platform support and
      // constraints live in each provider's `send` action.
      await space.send(removeMemberContent(users));
    },
    leave: async (): Promise<void> => {
      // Sugar for `space.send(leaveSpace())`. Fire-and-forget; the
      // (always-undefined) result is discarded. Per-platform support and
      // constraints live in each provider's `send` action.
      await space.send(leaveSpaceContent());
    },
    startTyping: async () => {
      // Sugar for `space.send(typing("start"))`. Typing is fire-and-forget;
      // providers handle it inside their `send` action and any platforms
      // without a typing API silently no-op.
      await space.send(typingContent("start"));
    },
    stopTyping: async () => {
      await space.send(typingContent("stop"));
    },
    responding: async <T>(fn: () => T | Promise<T>): Promise<T> => {
      await space.send(typingContent("start"));
      try {
        return await fn();
      } finally {
        await space.send(typingContent("stop")).catch(() => {});
      }
    },
  };
  return space;
}

export function buildMessage(params: BuildMessageParams): Message {
  const { definition, space } = params;

  // Late-bound self reference so `react()` can pass the built Message as the
  // reaction target.
  let self: Message | undefined;

  const requireBuiltMessage = (action: string): Message => {
    if (!self) {
      throw new Error(
        `${action}() called before message construction completed (internal bug)`
      );
    }
    return self;
  };

  const react = async (
    emoji: string
  ): Promise<
    (Message<string, AgentSender> & { content: Reaction }) | undefined
  > => {
    const target = requireBuiltMessage("react");
    // Sugar for `space.send(reaction(emoji, target))`. The resolved Message
    // is the reaction handle a caller keeps to unsend later; `undefined`
    // when the platform doesn't support reactions (UnsupportedError → warn).
    return await space.send(reactionContent(emoji, target));
  };

  async function reply(
    content: ContentInput
  ): Promise<Message<string, AgentSender> | undefined>;
  async function reply(
    ...content: [ContentInput, ContentInput, ...ContentInput[]]
  ): Promise<Message<string, AgentSender>[]>;
  async function reply(
    ...content: [ContentInput, ...ContentInput[]]
  ): Promise<
    Message<string, AgentSender> | Message<string, AgentSender>[] | undefined
  > {
    const target = requireBuiltMessage("reply");
    const wrapped = content.map((c) => replyContent(c, target)) as [
      ContentInput,
      ...ContentInput[],
    ];
    // The cast mirrors the existing `sendImpl as Space["send"]` below —
    // overload resolution can't pick the right shape from a generic
    // spread, but the runtime delegates 1:1.
    return (
      space.send as (
        ...c: [ContentInput, ...ContentInput[]]
      ) => Promise<
        | Message<string, AgentSender>
        | Message<string, AgentSender>[]
        | undefined
      >
    )(...wrapped);
  }

  const edit = async (newContent: ContentInput): Promise<void> => {
    // Defense-in-depth: the `edit()` content builder enforces the same guard
    // before resolution, but checking here gives a clearer call-site stack
    // for the most common misuse (calling `.edit()` on an inbound message).
    const target = requireBuiltMessage("edit");
    if (target.direction !== "outbound") {
      throw new Error(
        `cannot edit message ${target.id}: only outbound messages can be edited (direction: "${target.direction}")`
      );
    }
    await space.send(editContent(newContent, target));
  };

  const unsend = async (): Promise<void> => {
    // Defense-in-depth: the `unsend()` content builder enforces the same
    // guard, but checking here gives a clearer call-site stack for the most
    // common misuse (calling `.unsend()` on an inbound message).
    const target = requireBuiltMessage("unsend");
    if (target.direction !== "outbound") {
      throw new Error(
        `cannot unsend message ${target.id}: only outbound messages can be unsent (direction: "${target.direction}")`
      );
    }
    await space.send(unsendContent(target));
  };

  const read = async (): Promise<void> => {
    // Defense-in-depth: the `read()` content builder enforces the same
    // guard, but checking here gives a clearer call-site stack for the most
    // common misuse (calling `.read()` on an outbound message).
    const target = requireBuiltMessage("read");
    if (target.direction !== "inbound") {
      throw new Error(
        `cannot mark message ${target.id} as read: only inbound messages can be marked read (direction: "${target.direction}")`
      );
    }
    await space.send(readContent(target));
  };

  // Outbound senders are structurally tagged with `kind: "agent"` so the
  // runtime shape matches the `AgentSender` type advertised by `send()`
  // / `reply()` returns. Inbound senders are passed through untouched.
  const buildSenderWithPlatform = ():
    | ({ id: string } & Record<string, unknown>)
    | undefined => {
    if (params.sender === undefined) {
      return;
    }
    if (params.direction === "outbound") {
      return {
        ...params.sender,
        __platform: definition.name,
        kind: "agent" as const,
      };
    }
    return { ...params.sender, __platform: definition.name };
  };
  const senderWithPlatform = buildSenderWithPlatform();

  // Platform-defined sugar methods declared via `PlatformDef.message.actions`.
  // Each factory takes `self` as its first argument; the wrapper supplies
  // `self` lazily (via `requireBuiltMessage`) so it sees the constructed
  // object, then calls `space.send(factory(self, ...args))`. Spread order
  // below mirrors `buildSpace` — actions go *before* the hardcoded universal
  // sugar (`react`, `reply`, `edit`) so a same-named action loses both at
  // runtime and at the type level (via `Exclude<…, keyof Message>`).
  const messagePlatformActions: Record<
    string,
    (...args: unknown[]) => Promise<void>
  > = {};
  const declaredMessageActions = (
    definition.message as
      | {
          actions?: Record<
            string,
            (message: Message, ...args: unknown[]) => Promise<void>
          >;
        }
      | undefined
  )?.actions;
  if (declaredMessageActions) {
    for (const [name, factory] of Object.entries(declaredMessageActions)) {
      if (RESERVED_MESSAGE_KEYS.has(name)) {
        warnReservedAction("message", name, definition.name);
        continue;
      }
      messagePlatformActions[name] = async (...args: unknown[]) => {
        const target = requireBuiltMessage(name);
        await factory(target, ...args);
      };
    }
  }

  const message = {
    ...params.extras,
    ...messagePlatformActions,
    id: params.id,
    content: params.content,
    direction: params.direction,
    platform: definition.name,
    react,
    read,
    reply,
    edit,
    unsend,
    sender: senderWithPlatform,
    space,
    timestamp: params.timestamp,
  } as Message;
  self = message;
  return message;
}

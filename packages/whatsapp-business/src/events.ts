import type {
  InboundMessage,
  StatusUpdate,
  WhatsAppClient,
  WhatsAppEvent,
} from "@photon-ai/whatsapp-business";
import { type ManagedStream, stream } from "@spectrum-ts/core";
import {
  createLogger,
  createStreamGroup,
  errorAttrs,
} from "@spectrum-ts/core/authoring";
import { addLineObserver, lineKey } from "./lines";
import type { WhatsAppClients, WhatsAppMessage } from "./types";

const streamLog = createLogger("spectrum.whatsapp.stream");

/**
 * Maximum number of unread status updates buffered per subscriber when a
 * `messageStatus` consumer falls behind. Older non-failed updates are evicted
 * before any `failed` update so a slow consumer neither stalls `messages` nor
 * drops async failure alerts.
 */
export const DEFAULT_STATUS_BUFFER_LIMIT = 1024;

/** Delivery lifecycle state reported by Meta WhatsApp Cloud API status webhooks. */
export type WhatsAppMessageStatus =
  | "sent"
  | "delivered"
  | "read"
  | "played"
  | "failed";

/** Structured Meta WhatsApp Cloud API error attached to failed status updates. */
export interface WhatsAppApiError {
  readonly code: number;
  readonly details?: string;
  readonly href?: string;
  readonly message?: string;
  readonly title: string;
}

/** Conversation metadata reported alongside a WhatsApp status update. */
export interface WhatsAppStatusConversation {
  readonly expiration?: Date;
  readonly id: string;
  readonly originType: string;
}

/** Pricing/billing metadata reported alongside a WhatsApp status update. */
export interface WhatsAppStatusPricing {
  readonly billable: boolean;
  readonly category: string;
  readonly pricingModel: string;
  readonly type: string;
}

/**
 * Outbound WhatsApp Business message status update (delivery/read/failure
 * webhook forwarded by the gateway), enriched with the business `phoneNumberId`
 * that owns the line.
 */
export interface WhatsAppStatusUpdate {
  readonly conversation?: WhatsAppStatusConversation;
  /** Structured Meta error details when `status === "failed"` (e.g. `131042`). */
  readonly errors: readonly WhatsAppApiError[];
  /** Meta WhatsApp message ID (`wamid`), matching `sent.id` for single-part sends. */
  readonly id: string;
  /** Business phone number ID that owns the sending line (distinguishes lines in multi-line cloud setups). */
  readonly phoneNumberId: string;
  readonly pricing?: WhatsAppStatusPricing;
  /**
   * Recipient phone number in digits-only format (no leading `+`) when
   * provided by Meta, or `""` when Meta omits the phone number (for example
   * business-scoped users). Prefer `id` for correlating with `space.send()`.
   */
  readonly recipientId: string;
  readonly status: WhatsAppMessageStatus;
  readonly timestamp: Date;
}

const ignoreError = () => undefined;

// Explicitly pick contracted public fields so uncontracted upstream properties
// (such as `bizOpaqueCallbackData` or `recipientUserId`) never leak at runtime.
const toWhatsAppStatusUpdate = (
  update: StatusUpdate,
  phoneNumberId: string
): WhatsAppStatusUpdate => {
  const errors: readonly WhatsAppApiError[] = update.errors.map((err) => ({
    code: err.code,
    title: err.title,
    ...(err.message === undefined ? {} : { message: err.message }),
    ...(err.details === undefined ? {} : { details: err.details }),
    ...(err.href === undefined ? {} : { href: err.href }),
  }));

  return {
    id: update.id,
    status: update.status,
    recipientId: update.recipientId,
    phoneNumberId,
    timestamp: update.timestamp,
    errors,
    ...(update.conversation
      ? {
          conversation: {
            id: update.conversation.id,
            originType: update.conversation.originType,
            ...(update.conversation.expiration === undefined
              ? {}
              : { expiration: update.conversation.expiration }),
          },
        }
      : {}),
    ...(update.pricing
      ? {
          pricing: {
            billable: update.pricing.billable,
            category: update.pricing.category,
            pricingModel: update.pricing.pricingModel,
            type: update.pricing.type,
          },
        }
      : {}),
  };
};

interface HubListener<T> {
  end(error?: unknown): void;
  push(value: T): void;
}

interface HubRun {
  stop(): Promise<void>;
  stopped: boolean;
}

interface LineEventHub {
  addMessageListener(listener: HubListener<InboundMessage>): void;
  addStatusListener(listener: HubListener<StatusUpdate>): void;
  removeMessageListener(listener: HubListener<InboundMessage>): Promise<void>;
  removeStatusListener(listener: HubListener<StatusUpdate>): Promise<void>;
}

const lineHubs = new WeakMap<WhatsAppClient, LineEventHub>();

const STOP_TOKEN: unique symbol = Symbol("stop");

// Shares a single `client.events.subscribe(...)` gRPC stream per WhatsApp line
// across both `messages` and `messageStatus` consumers:
// - Starts lazily on the first attached listener (0 -> 1).
// - Closes when the last listener detaches (1 -> 0), and closes the underlying
//   subscription on natural EOF or stream error as well.
// - Drops unobserved event kinds in O(1), and hands observed events off
//   synchronously so neither `messages` nor `messageStatus` can stall or
//   deadlock the other on the shared line stream.
const createLineEventHub = (client: WhatsAppClient): LineEventHub => {
  const messageListeners = new Set<HubListener<InboundMessage>>();
  const statusListeners = new Set<HubListener<StatusUpdate>>();
  let activeRun: HubRun | undefined;

  const dispatchMessage = (message: InboundMessage): void => {
    if (messageListeners.size === 0) {
      return;
    }
    for (const listener of Array.from(messageListeners)) {
      listener.push(message);
    }
  };

  const dispatchStatus = (update: StatusUpdate): void => {
    if (statusListeners.size === 0) {
      return;
    }
    for (const listener of Array.from(statusListeners)) {
      listener.push(update);
    }
  };

  const dispatchEvent = (event: WhatsAppEvent): void => {
    if (event.type === "message") {
      dispatchMessage(event.message);
      return;
    }
    if (event.type === "status") {
      dispatchStatus(event.status);
    }
  };

  const startRun = (): void => {
    const eventStream = client.events.subscribe({
      // The client heals disconnects AND silently stalled streams on its own
      // (its stallTimeoutMs converts missed heartbeats into a reconnect with
      // cursor gap-fill). Surface each attempt and cause for operators.
      reconnect: {
        onReconnect: (attempt, cause) => {
          streamLog.warn(
            "whatsapp live stream reconnecting",
            {
              "spectrum.whatsapp.line": lineKey(client),
              "spectrum.whatsapp.reconnect_attempt": attempt,
              ...(cause === undefined ? {} : errorAttrs(cause)),
            },
            cause instanceof Error ? cause : undefined
          );
        },
      },
    });
    const iterator = eventStream[Symbol.asyncIterator]();

    // Per-iteration single-slot wakeup so `Promise.race` never attaches
    // cumulative reaction records onto a long-lived unresolved promise.
    let wakeStop: (() => void) | undefined;
    let underlyingClosed = false;
    let pump: Promise<void> | undefined;

    const closeUnderlying = async (): Promise<void> => {
      if (underlyingClosed) {
        return;
      }
      underlyingClosed = true;
      await Promise.allSettled([
        Promise.resolve().then(() =>
          typeof eventStream.close === "function"
            ? eventStream.close()
            : undefined
        ),
        Promise.resolve().then(() => iterator.return?.(undefined)),
      ]);
    };

    const nextOrStop = async (
      run: HubRun
    ): Promise<IteratorResult<WhatsAppEvent> | typeof STOP_TOKEN> => {
      if (run.stopped) {
        return STOP_TOKEN;
      }
      const nextPromise = iterator.next();
      nextPromise.catch(ignoreError);
      const stopWait = new Promise<typeof STOP_TOKEN>((resolve) => {
        wakeStop = () => resolve(STOP_TOKEN);
      });
      try {
        return await Promise.race([nextPromise, stopWait]);
      } finally {
        wakeStop = undefined;
      }
    };

    const detachDyingListeners = (
      run: HubRun
    ): {
      messages: HubListener<InboundMessage>[];
      statuses: HubListener<StatusUpdate>[];
    } => {
      if (run.stopped || activeRun !== run) {
        return { messages: [], statuses: [] };
      }
      activeRun = undefined;
      const doomed = {
        messages: Array.from(messageListeners),
        statuses: Array.from(statusListeners),
      };
      messageListeners.clear();
      statusListeners.clear();
      return doomed;
    };

    const endDetachedListeners = (
      doomed: {
        messages: HubListener<InboundMessage>[];
        statuses: HubListener<StatusUpdate>[];
      },
      error?: unknown
    ): void => {
      for (const listener of doomed.messages) {
        listener.end(error);
      }
      for (const listener of doomed.statuses) {
        listener.end(error);
      }
    };

    const pumpRun = async (run: HubRun): Promise<void> => {
      let hasError = false;
      let terminalError: unknown;
      try {
        while (!run.stopped) {
          const raceResult = await nextOrStop(run);
          if (raceResult === STOP_TOKEN || run.stopped || raceResult.done) {
            break;
          }
          dispatchEvent(raceResult.value);
        }
      } catch (error) {
        hasError = true;
        terminalError = error;
      } finally {
        // Detach the dying run and snapshot its listeners BEFORE awaiting
        // `closeUnderlying()` so any listener attached during async teardown
        // starts a fresh run instead of being killed by this run's cleanup.
        const doomed = detachDyingListeners(run);
        await closeUnderlying();
        endDetachedListeners(doomed, hasError ? terminalError : undefined);
      }
    };

    const run: HubRun = {
      stopped: false,
      stop: async () => {
        if (run.stopped) {
          return;
        }
        run.stopped = true;
        const wake = wakeStop;
        wakeStop = undefined;
        wake?.();
        await closeUnderlying();
        await pump;
      },
    };

    // Assign `activeRun` before starting `pumpRun` so a synchronous throw from
    // the first `iterator.next()` still sees `activeRun === run` in `finally`.
    activeRun = run;
    pump = pumpRun(run);
  };

  const ensureStarted = (): void => {
    if (!activeRun) {
      startRun();
    }
  };

  const stopIfIdle = async (): Promise<void> => {
    if (messageListeners.size > 0 || statusListeners.size > 0) {
      return;
    }
    const run = activeRun;
    if (!run) {
      return;
    }
    activeRun = undefined;
    await run.stop();
  };

  return {
    addMessageListener: (listener) => {
      messageListeners.add(listener);
      try {
        ensureStarted();
      } catch (error) {
        messageListeners.delete(listener);
        throw error;
      }
    },
    addStatusListener: (listener) => {
      statusListeners.add(listener);
      try {
        ensureStarted();
      } catch (error) {
        statusListeners.delete(listener);
        throw error;
      }
    },
    removeMessageListener: async (listener) => {
      messageListeners.delete(listener);
      await stopIfIdle();
    },
    removeStatusListener: async (listener) => {
      statusListeners.delete(listener);
      await stopIfIdle();
    },
  };
};

const getLineHub = (client: WhatsAppClient): LineEventHub => {
  let hub = lineHubs.get(client);
  if (!hub) {
    hub = createLineEventHub(client);
    lineHubs.set(client, hub);
  }
  return hub;
};

// A group rather than `mergeStreams`, because the line set changes underneath
// us: the cloud token refresh reconciles newly provisioned and deprovisioned
// lines into the same array, and those have to reach a running stream.
// Lazily initializes on first iteration and disposes the line observer on both
// `.close()` and early `iterator.return()`.
export const createLineGroupStream = <T>(
  clients: WhatsAppClients,
  label: string,
  subscribeLine: (client: WhatsAppClient) => ManagedStream<T>
): ManagedStream<T> => {
  const group = createStreamGroup<T>({ label });
  let initialized = false;
  let closed = false;
  let disposeObserver: (() => void) | undefined;
  let closePromise: Promise<void> | undefined;

  const initIfNeeded = (): void => {
    if (initialized || closed) {
      return;
    }
    initialized = true;
    for (const client of clients) {
      group.add(lineKey(client), () => subscribeLine(client));
    }
    disposeObserver = addLineObserver(clients, {
      attach: (client) => {
        group.add(lineKey(client), () => subscribeLine(client));
      },
      detach: (client) => group.remove(lineKey(client)).then(() => undefined),
    });
  };

  const teardown = (): Promise<void> => {
    closed = true;
    closePromise ??= (async () => {
      disposeObserver?.();
      disposeObserver = undefined;
      await group.close();
    })();
    return closePromise;
  };

  return {
    close: teardown,
    [Symbol.asyncIterator]: () => {
      initIfNeeded();
      const iterator = group[Symbol.asyncIterator]();
      return {
        next: () => iterator.next(),
        return: async () => {
          await teardown();
          return { value: undefined, done: true };
        },
      };
    },
  };
};

// Serial non-blocking handoff from the shared `LineEventHub` into a
// `ManagedStream<TOut>`. Keeping `push()` synchronous guarantees neither
// `messages` nor `messageStatus` can backpressure or deadlock the other on the
// shared line stream (while `@spectrum-ts/core`'s broadcast pump enforces the
// per-subscriber failure-preserving bounded buffer for `messageStatus`).
const subscribeHubChannel = <TIn, TOut>(
  attach: (listener: HubListener<TIn>) => void,
  detach: (listener: HubListener<TIn>) => Promise<void>,
  mapValue: (value: TIn) => readonly TOut[]
): ManagedStream<TOut> =>
  stream<TOut>((emit, end) => {
    let pending = Promise.resolve();
    let closed = false;

    const listener: HubListener<TIn> = {
      push: (value) => {
        if (closed) {
          return;
        }
        const items = mapValue(value);
        for (const item of items) {
          pending = pending.then(() =>
            closed ? undefined : emit(item).catch(ignoreError)
          );
        }
      },
      end: (error) => {
        if (closed) {
          return;
        }
        pending = pending.then(() => {
          if (!closed) {
            end(error);
          }
        });
      },
    };

    attach(listener);
    return async () => {
      closed = true;
      await detach(listener);
    };
  });

export const subscribeLineMessages = (
  client: WhatsAppClient,
  mapInbound: (
    client: WhatsAppClient,
    message: InboundMessage
  ) => WhatsAppMessage[]
): ManagedStream<WhatsAppMessage> => {
  const hub = getLineHub(client);
  return subscribeHubChannel<InboundMessage, WhatsAppMessage>(
    (listener) => hub.addMessageListener(listener),
    (listener) => hub.removeMessageListener(listener),
    (message) => {
      // One unmappable event must not kill the live stream: a mapping throw
      // here ends the merged stream for the whole project, and nothing
      // downstream restarts it. Skip the event and keep pumping.
      try {
        return mapInbound(client, message);
      } catch (error) {
        streamLog.warn(
          "skipping unmappable whatsapp message event",
          {
            "spectrum.whatsapp.message_id": message.id,
            ...errorAttrs(error),
          },
          error instanceof Error ? error : undefined
        );
        return [];
      }
    }
  );
};

const subscribeLineStatus = (
  client: WhatsAppClient
): ManagedStream<WhatsAppStatusUpdate> => {
  const hub = getLineHub(client);
  return subscribeHubChannel<StatusUpdate, WhatsAppStatusUpdate>(
    (listener) => hub.addStatusListener(listener),
    (listener) => hub.removeStatusListener(listener),
    (update) => {
      // One malformed status payload must not kill the shared line hub or
      // disrupt `messages` on the same line.
      try {
        return [toWhatsAppStatusUpdate(update, lineKey(client))];
      } catch (error) {
        streamLog.warn(
          "skipping unmappable whatsapp status event",
          {
            "spectrum.whatsapp.line": lineKey(client),
            "spectrum.whatsapp.message_id": update?.id,
            ...errorAttrs(error),
          },
          error instanceof Error ? error : undefined
        );
        return [];
      }
    }
  );
};

export const messageStatus = (
  clients: WhatsAppClients
): ManagedStream<WhatsAppStatusUpdate> =>
  createLineGroupStream(clients, "whatsapp.messageStatus", subscribeLineStatus);

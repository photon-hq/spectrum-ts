import type {
  InboundMessage,
  StatusUpdate,
  WhatsAppClient,
  WhatsAppEvent,
} from "@photon-ai/whatsapp-business";
import type { ManagedStream } from "@spectrum-ts/core";
import {
  createLogger,
  createStreamGroup,
  errorAttrs,
} from "@spectrum-ts/core/authoring";
import { addLineObserver, lineKey } from "./lines";
import type { WhatsAppClients, WhatsAppMessage } from "./types";

const streamLog = createLogger("spectrum.whatsapp.stream");

/**
 * Maximum number of unread status updates buffered per line when a `status`
 * consumer falls behind. Older updates are evicted once full so a slow status
 * consumer can neither stall `messages` delivery nor leak unbounded memory.
 */
export const DEFAULT_STATUS_BUFFER_LIMIT = 1024;

/**
 * Outbound WhatsApp Business message status update (delivery/read/failure
 * webhook forwarded by the gateway), enriched with the business `phoneNumberId`
 * that owns the line.
 */
export interface WhatsAppStatusUpdate extends StatusUpdate {
  readonly phoneNumberId: string;
}

export interface StatusStreamOptions {
  readonly bufferLimit?: number;
}

const ignoreError = () => undefined;

const normalizeBufferLimit = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : DEFAULT_STATUS_BUFFER_LIMIT;

interface StatusQueueWaiter {
  readonly reject: (error: unknown) => void;
  readonly resolve: (
    result: IteratorResult<WhatsAppStatusUpdate, undefined>
  ) => void;
}

interface BoundedStatusQueue {
  close(): void;
  end(error?: unknown): void;
  next(): Promise<IteratorResult<WhatsAppStatusUpdate, undefined>>;
  /** Returns `false` when an older buffered update had to be evicted. */
  push(value: WhatsAppStatusUpdate): boolean;
}

// Fixed-capacity O(1) ring buffer for status updates. On normal EOF (`end()`),
// remaining buffered items drain before `{ done: true }`; on explicit consumer
// teardown (`close()`), buffered items are dropped immediately.
const createBoundedStatusQueue = (capacity: number): BoundedStatusQueue => {
  const limit = normalizeBufferLimit(capacity);
  const ring: (WhatsAppStatusUpdate | undefined)[] = new Array(limit);
  const waiters: StatusQueueWaiter[] = [];
  let head = 0;
  let size = 0;
  let ended = false;
  let closed = false;
  let hasTerminalError = false;
  let terminalError: unknown;

  const push = (value: WhatsAppStatusUpdate): boolean => {
    if (closed || ended) {
      return true;
    }
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return true;
    }
    let evicted = false;
    if (size === limit) {
      ring[head] = undefined;
      head = (head + 1) % limit;
      size -= 1;
      evicted = true;
    }
    const tail = (head + size) % limit;
    ring[tail] = value;
    size += 1;
    return !evicted;
  };

  const end = (error?: unknown): void => {
    if (closed || ended) {
      return;
    }
    ended = true;
    if (error !== undefined) {
      hasTerminalError = true;
      terminalError = error;
    }
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (!waiter) {
        continue;
      }
      if (hasTerminalError) {
        const err = terminalError;
        hasTerminalError = false;
        terminalError = undefined;
        waiter.reject(err);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    ended = true;
    hasTerminalError = false;
    terminalError = undefined;
    ring.fill(undefined);
    head = 0;
    size = 0;
    while (waiters.length > 0) {
      waiters.shift()?.resolve({ value: undefined, done: true });
    }
  };

  const next = (): Promise<IteratorResult<WhatsAppStatusUpdate, undefined>> => {
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (size > 0) {
      const value = ring[head] as WhatsAppStatusUpdate;
      ring[head] = undefined;
      head = (head + 1) % limit;
      size -= 1;
      return Promise.resolve({ value, done: false });
    }
    if (ended) {
      if (hasTerminalError) {
        const err = terminalError;
        hasTerminalError = false;
        terminalError = undefined;
        return Promise.reject(err);
      }
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  return { close, end, next, push };
};

interface MessageListener {
  end(error?: unknown): void;
  onMessage(message: InboundMessage): Promise<void>;
}

interface StatusListener {
  end(error?: unknown): void;
  push(update: WhatsAppStatusUpdate): void;
}

interface HubRun {
  stop(): Promise<void>;
  stopped: boolean;
}

interface LineEventHub {
  addMessageListener(listener: MessageListener): void;
  addStatusListener(listener: StatusListener): void;
  removeMessageListener(listener: MessageListener): Promise<void>;
  removeStatusListener(listener: StatusListener): Promise<void>;
}

const lineHubs = new WeakMap<WhatsAppClient, LineEventHub>();

const STOP_TOKEN: unique symbol = Symbol("stop");

// Shares a single `client.events.subscribe(...)` gRPC stream per WhatsApp line
// across both `messages` and `status` consumers:
// - Starts lazily on the first attached listener (0 -> 1).
// - Closes when the last listener detaches (1 -> 0), and closes the underlying
//   subscription on natural EOF or stream error as well.
// - Drops `status` events in O(1) when unobserved, and fans them out via a
//   non-blocking bounded queue when observed so a slow `status` consumer never
//   stalls `messages`.
const createLineEventHub = (client: WhatsAppClient): LineEventHub => {
  const messageListeners = new Set<MessageListener>();
  const statusListeners = new Set<StatusListener>();
  let activeRun: HubRun | undefined;

  const endAllListeners = (error?: unknown): void => {
    const currentMessages = Array.from(messageListeners);
    const currentStatuses = Array.from(statusListeners);
    messageListeners.clear();
    statusListeners.clear();
    for (const listener of currentMessages) {
      listener.end(error);
    }
    for (const listener of currentStatuses) {
      listener.end(error);
    }
  };

  const dispatchMessage = async (
    run: HubRun,
    message: InboundMessage
  ): Promise<void> => {
    if (messageListeners.size === 0) {
      return;
    }
    for (const listener of Array.from(messageListeners)) {
      if (run.stopped) {
        return;
      }
      try {
        await listener.onMessage(message);
      } catch {
        // Listener closed mid-emit; its cleanup removes it from the set.
      }
    }
  };

  const dispatchStatus = (update: StatusUpdate): void => {
    if (statusListeners.size === 0) {
      return;
    }
    const enriched: WhatsAppStatusUpdate = {
      ...update,
      phoneNumberId: lineKey(client),
    };
    for (const listener of Array.from(statusListeners)) {
      listener.push(enriched);
    }
  };

  const dispatchEvent = async (
    run: HubRun,
    event: WhatsAppEvent
  ): Promise<void> => {
    if (event.type === "message") {
      await dispatchMessage(run, event.message);
      return;
    }
    if (event.type === "status") {
      dispatchStatus(event.status);
    }
  };

  const finishRun = (run: HubRun, error?: unknown): void => {
    if (run.stopped || activeRun !== run) {
      return;
    }
    activeRun = undefined;
    endAllListeners(error);
  };

  const startRun = (): void => {
    const eventStream = client.events.subscribe({
      // The client heals disconnects AND silently stalled streams on its own
      // (its stallTimeoutMs converts missed heartbeats into a reconnect with
      // cursor gap-fill). That recovery is invisible from out here, so surface
      // each attempt for operators — without this a stalled stream heals with
      // zero log evidence and a flapping upstream is indistinguishable from a
      // healthy one.
      reconnect: {
        onReconnect: (attempt) => {
          streamLog.warn("whatsapp live stream reconnecting", {
            "spectrum.whatsapp.reconnect_attempt": attempt,
          });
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

    const pumpRun = async (run: HubRun): Promise<void> => {
      let hasError = false;
      let terminalError: unknown;
      try {
        while (!run.stopped) {
          const raceResult = await nextOrStop(run);
          if (raceResult === STOP_TOKEN || run.stopped || raceResult.done) {
            break;
          }
          await dispatchEvent(run, raceResult.value);
        }
      } catch (error) {
        hasError = true;
        terminalError = error;
      } finally {
        await closeUnderlying();
        if (!run.stopped) {
          finishRun(run, hasError ? terminalError : undefined);
        }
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
    // the first `iterator.next()` still sees `activeRun === run` in `finishRun`.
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

// Lossless backpressure-aware queue for inbound messages: hands off immediately
// when a consumer is already waiting (so sibling `status` delivery is not
// blocked while the consumer handles an already-delivered message), buffers up
// to 1 unread item, and pauses the producer once full.
interface MessageQueueWaiter {
  readonly reject: (error: unknown) => void;
  readonly resolve: (
    result: IteratorResult<WhatsAppMessage, undefined>
  ) => void;
}

const createBackpressureMessageQueue = () => {
  const buffer: WhatsAppMessage[] = [];
  const waiters: MessageQueueWaiter[] = [];
  const spaceWaiters: (() => void)[] = [];
  let ended = false;
  let closed = false;
  let hasTerminalError = false;
  let terminalError: unknown;

  const wakeSpace = (): void => {
    while (
      spaceWaiters.length > 0 &&
      (buffer.length === 0 || closed || ended)
    ) {
      spaceWaiters.shift()?.();
    }
  };

  const enqueue = async (value: WhatsAppMessage): Promise<void> => {
    if (closed || ended) {
      return;
    }
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return;
    }
    while (buffer.length > 0 && !closed && !ended) {
      await new Promise<void>((resolve) => {
        spaceWaiters.push(resolve);
      });
    }
    if (closed || ended) {
      return;
    }
    const nextWaiter = waiters.shift();
    if (nextWaiter) {
      nextWaiter.resolve({ value, done: false });
    } else {
      buffer.push(value);
    }
  };

  const end = (error?: unknown): void => {
    if (closed || ended) {
      return;
    }
    ended = true;
    if (error !== undefined) {
      hasTerminalError = true;
      terminalError = error;
    }
    wakeSpace();
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (!waiter) {
        continue;
      }
      if (hasTerminalError) {
        const err = terminalError;
        hasTerminalError = false;
        terminalError = undefined;
        waiter.reject(err);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    ended = true;
    hasTerminalError = false;
    terminalError = undefined;
    buffer.length = 0;
    wakeSpace();
    while (waiters.length > 0) {
      waiters.shift()?.resolve({ value: undefined, done: true });
    }
  };

  const next = (): Promise<IteratorResult<WhatsAppMessage, undefined>> => {
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (buffer.length > 0) {
      const value = buffer.shift() as WhatsAppMessage;
      wakeSpace();
      return Promise.resolve({ value, done: false });
    }
    if (ended) {
      if (hasTerminalError) {
        const err = terminalError;
        hasTerminalError = false;
        terminalError = undefined;
        return Promise.reject(err);
      }
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  return { close, end, enqueue, next };
};

export const subscribeLineMessages = (
  client: WhatsAppClient,
  mapInbound: (
    client: WhatsAppClient,
    message: InboundMessage
  ) => WhatsAppMessage[]
): ManagedStream<WhatsAppMessage> => {
  const queue = createBackpressureMessageQueue();
  const hub = getLineHub(client);
  let attached = false;
  let closed = false;
  let teardownPromise: Promise<void> | undefined;

  const listener: MessageListener = {
    onMessage: async (message) => {
      // One unmappable event must not kill the live stream: a mapping throw
      // here ends the merged stream for the whole project, and nothing
      // downstream restarts it. Skip the event and keep pumping.
      let mapped: WhatsAppMessage[];
      try {
        mapped = mapInbound(client, message);
      } catch (error) {
        streamLog.warn(
          "skipping unmappable whatsapp message event",
          {
            "spectrum.whatsapp.message_id": message.id,
            ...errorAttrs(error),
          },
          error instanceof Error ? error : undefined
        );
        return;
      }
      for (const item of mapped) {
        await queue.enqueue(item);
      }
    },
    end: (error) => {
      queue.end(error);
    },
  };

  const attachIfNeeded = (): void => {
    if (attached || closed) {
      return;
    }
    attached = true;
    try {
      hub.addMessageListener(listener);
    } catch (error) {
      attached = false;
      throw error;
    }
  };

  const teardown = (): Promise<void> => {
    closed = true;
    teardownPromise ??= (async () => {
      queue.close();
      if (attached) {
        await hub.removeMessageListener(listener);
      }
    })();
    return teardownPromise;
  };

  return {
    close: teardown,
    [Symbol.asyncIterator]: () => {
      attachIfNeeded();
      return {
        next: () => queue.next(),
        return: async () => {
          await teardown();
          return { value: undefined, done: true };
        },
      };
    },
  };
};

const subscribeLineStatus = (
  client: WhatsAppClient,
  bufferLimit: number
): ManagedStream<WhatsAppStatusUpdate> => {
  const queue = createBoundedStatusQueue(bufferLimit);
  const hub = getLineHub(client);
  let droppedCount = 0;
  let attached = false;
  let closed = false;
  let teardownPromise: Promise<void> | undefined;

  const listener: StatusListener = {
    push: (update) => {
      if (!queue.push(update)) {
        droppedCount += 1;
        if (droppedCount === 1 || droppedCount % bufferLimit === 0) {
          streamLog.warn(
            "whatsapp status buffer full; dropping oldest status update",
            {
              "spectrum.whatsapp.line": lineKey(client),
              "spectrum.whatsapp.status_buffer_limit": bufferLimit,
              "spectrum.whatsapp.status_dropped_count": droppedCount,
            }
          );
        }
      }
    },
    end: (error) => {
      queue.end(error);
    },
  };

  // Lazily attach to the hub on first iteration (matching `subscribeLineMessages`).
  const attachIfNeeded = (): void => {
    if (attached || closed) {
      return;
    }
    attached = true;
    try {
      hub.addStatusListener(listener);
    } catch (error) {
      attached = false;
      throw error;
    }
  };

  const teardown = (): Promise<void> => {
    closed = true;
    teardownPromise ??= (async () => {
      queue.close();
      if (attached) {
        await hub.removeStatusListener(listener);
      }
    })();
    return teardownPromise;
  };

  return {
    close: teardown,
    [Symbol.asyncIterator]: () => {
      attachIfNeeded();
      return {
        next: () => queue.next(),
        return: async () => {
          await teardown();
          return { value: undefined, done: true };
        },
      };
    },
  };
};

export const status = (
  clients: WhatsAppClients,
  options?: StatusStreamOptions
): ManagedStream<WhatsAppStatusUpdate> => {
  const bufferLimit = normalizeBufferLimit(options?.bufferLimit);
  return createLineGroupStream(clients, "whatsapp.status", (client) =>
    subscribeLineStatus(client, bufferLimit)
  );
};

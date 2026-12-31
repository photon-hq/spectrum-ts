import { Repeater } from "@repeaterjs/repeater";

export interface ManagedStream<T> extends AsyncIterable<T> {
  close(): Promise<void>;
}

export interface AsyncQueue<T> {
  close(): void;
  iterable: AsyncIterable<T>;
  push(value: T): void;
}

/**
 * Unbounded FIFO queue with `AsyncIterable` consumer. Used by FusorCore to feed
 * the per-platform message stream — events pushed before a consumer attaches
 * are buffered, and a pending `next()` is woken when a value arrives.
 */
export function createAsyncQueue<T>(): AsyncQueue<T> {
  const buffer: T[] = [];
  const resolvers: ((result: IteratorResult<T, undefined>) => void)[] = [];
  let closed = false;

  const push = (value: T): void => {
    if (closed) {
      return;
    }
    const resolver = resolvers.shift();
    if (resolver) {
      resolver({ value, done: false });
    } else {
      buffer.push(value);
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    while (resolvers.length > 0) {
      const resolver = resolvers.shift();
      resolver?.({ value: undefined, done: true });
    }
  };

  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<T, undefined>> {
          if (buffer.length > 0) {
            const value = buffer.shift() as T;
            return Promise.resolve({ value, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        },
        return(): Promise<IteratorResult<T, undefined>> {
          close();
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };

  return { iterable, push, close };
}

type StreamCleanup = void | (() => void | Promise<void>);

const ignoreCleanupError = () => undefined;

export function stream<T>(
  setup: (
    emit: (value: T) => Promise<void>,
    end: (error?: unknown) => void
  ) => StreamCleanup | Promise<StreamCleanup>
): ManagedStream<T> {
  const repeater = new Repeater<T>(async (push, stop) => {
    const emit = async (value: T): Promise<void> => {
      try {
        await push(value);
      } catch (error) {
        stop(error);
        throw error;
      }
    };
    const end = (error?: unknown) => {
      stop(error);
    };
    const cleanup = await setup(emit, end);

    try {
      await stop;
    } finally {
      await cleanup?.();
    }
  });

  return Object.assign(repeater, {
    close: async () => {
      await repeater.return(undefined).catch(ignoreCleanupError);
    },
  });
}

/**
 * Merges a fixed set of streams. The result represents all of them: it ends
 * once every member has ended — immediately, for an empty set — and one
 * member's error ends the whole merge.
 *
 * For a set that changes while the stream runs, use `createStreamGroup`
 * (`@spectrum-ts/core/authoring`), which ends only on `close()` and drops a
 * failed member instead of tearing down its siblings.
 */
export function mergeStreams<T>(
  streams: readonly ManagedStream<T>[]
): ManagedStream<T> {
  return stream<T>((emit, end) => {
    if (streams.length === 0) {
      end();
      return;
    }

    let openStreams = streams.length;
    const workers = streams.map(async (source) => {
      try {
        for await (const value of source) {
          await emit(value);
        }
      } catch (error) {
        end(error);
      } finally {
        openStreams -= 1;
        if (openStreams === 0) {
          end();
        }
      }
    });

    return async () => {
      await Promise.allSettled(streams.map((source) => source.close()));
      await Promise.allSettled(workers).catch(ignoreCleanupError);
    };
  });
}

export interface Broadcaster<T> {
  close(): Promise<void>;
  subscribe(): ManagedStream<T>;
}

export interface BroadcastDropInfo {
  /** Normalized per-subscriber buffer limit enforced by the broadcaster. */
  readonly limit: number;
  /**
   * `true` when the evicted item satisfied `BroadcastOptions.preserve`
   * (only happens when the entire buffer is full of preserved items and a new
   * preserved item arrives).
   */
  readonly preserved: boolean;
}

export interface BroadcastOptions<T = unknown> {
  /**
   * Maximum unread items buffered per subscriber. Must be a positive finite
   * number (clamped to 65,536) or `Infinity` (disables bounding). Throws
   * `RangeError` for `<= 0`, `-Infinity`, or `NaN`.
   */
  maxBuffered?: number;
  /** Invoked when a subscriber's buffer drops an item due to capacity. */
  onDrop?: (droppedCount: number, info: BroadcastDropInfo) => void;
  /**
   * Optional eviction priority predicate. When the buffer is full, the oldest
   * non-preserved item is evicted first; a non-preserved incoming item never
   * evicts a preserved buffered item.
   */
  preserve?: (value: T) => boolean;
}

interface QueueWaiter<T> {
  reject: (error: unknown) => void;
  resolve: (result: IteratorResult<T, undefined>) => void;
}

interface QueuePushResult {
  readonly evicted: boolean;
  readonly evictedPreserved: boolean;
}

interface BoundedQueue<T> {
  close(): void;
  end(error?: unknown): void;
  next(): Promise<IteratorResult<T, undefined>>;
  push(value: T): QueuePushResult;
}

const MAX_BROADCAST_BUFFER_LIMIT = 65_536;

const resolveMaxBuffered = (
  capacity: number | undefined
): number | undefined => {
  if (capacity === undefined || capacity === Number.POSITIVE_INFINITY) {
    return;
  }
  if (!Number.isFinite(capacity) || capacity <= 0) {
    throw new RangeError(
      `BroadcastOptions.maxBuffered must be a positive number or Infinity (got ${capacity})`
    );
  }
  return Math.min(
    MAX_BROADCAST_BUFFER_LIMIT,
    Math.max(1, Math.floor(capacity))
  );
};

interface SeqEntry<T> {
  readonly seq: number;
  readonly value: T;
}

interface RingQueue<T> {
  clear(): void;
  peek(): T | undefined;
  push(value: T): void;
  shift(): T | undefined;
  readonly size: number;
}

const createRingQueue = <T>(capacity: number): RingQueue<T> => {
  const buf: (T | undefined)[] = new Array(capacity);
  let head = 0;
  let count = 0;
  return {
    get size() {
      return count;
    },
    peek: () => (count > 0 ? buf[head] : undefined),
    push: (value: T) => {
      buf[(head + count) % capacity] = value;
      count += 1;
    },
    shift: () => {
      if (count === 0) {
        return;
      }
      const value = buf[head];
      buf[head] = undefined;
      head = (head + 1) % capacity;
      count -= 1;
      return value;
    },
    clear: () => {
      buf.fill(undefined);
      head = 0;
      count = 0;
    },
  };
};

// O(1) bounded FIFO queue with optional priority preservation: ordinary and
// preserved items live in separate ring queues tagged with a monotonic sequence
// number, so ordinary eviction never shifts retained entries while `next()`
// still drains in exact global arrival order.
const createBoundedQueue = <T>(
  limit: number,
  preserve?: (value: T) => boolean
): BoundedQueue<T> => {
  const ordinary = createRingQueue<SeqEntry<T>>(limit);
  const preserved = preserve ? createRingQueue<SeqEntry<T>>(limit) : undefined;
  const waiters: QueueWaiter<T>[] = [];
  let nextSeq = 0;
  let ended = false;
  let closed = false;
  let hasTerminalError = false;
  let terminalError: unknown;

  const totalSize = (): number => ordinary.size + (preserved?.size ?? 0);

  const shiftOldest = (): T | undefined => {
    const o = ordinary.peek();
    const p = preserved?.peek();
    if (o && p) {
      return o.seq < p.seq
        ? ordinary.shift()?.value
        : preserved?.shift()?.value;
    }
    if (p) {
      return preserved?.shift()?.value;
    }
    return ordinary.shift()?.value;
  };

  const push = (value: T): QueuePushResult => {
    if (closed || ended) {
      return { evicted: false, evictedPreserved: false };
    }
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return { evicted: false, evictedPreserved: false };
    }

    const isPreserved = preserved !== undefined && preserve?.(value) === true;
    let evicted = false;
    let evictedPreserved = false;
    if (totalSize() === limit) {
      if (ordinary.size > 0) {
        ordinary.shift();
        evicted = true;
      } else if (isPreserved && preserved) {
        // Every buffered slot holds a preserved item and the incoming item is
        // also preserved: evict the oldest preserved item for the fresher one.
        preserved.shift();
        evicted = true;
        evictedPreserved = true;
      } else {
        // Every buffered slot holds a preserved item and the incoming item is
        // not preserved: drop the incoming item so preserved items stay intact.
        return { evicted: true, evictedPreserved: false };
      }
    }

    const entry: SeqEntry<T> = { seq: nextSeq, value };
    nextSeq += 1;
    if (isPreserved && preserved) {
      preserved.push(entry);
    } else {
      ordinary.push(entry);
    }
    return { evicted, evictedPreserved };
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
    ordinary.clear();
    preserved?.clear();
    while (waiters.length > 0) {
      waiters.shift()?.resolve({ value: undefined, done: true });
    }
  };

  const next = (): Promise<IteratorResult<T, undefined>> => {
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (totalSize() > 0) {
      return Promise.resolve({ value: shiftOldest() as T, done: false });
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

interface BroadcastConsumer<T> {
  closeImmediate(): void;
  deliver(value: T): void;
  drain(): Promise<void>;
  end(error?: unknown): void;
}

interface PumpRun<T> {
  pump: Promise<void>;
  source: ManagedStream<T>;
  stopped: boolean;
}

/**
 * Fans out one upstream source to any number of independent subscribers.
 *
 * Accepts either:
 * - a fixed `ManagedStream<T>` (started once on first subscriber and kept open
 *   until EOF, error, or `broadcaster.close()` — required for non-restartable
 *   long-lived queues like Fusor event queues); or
 * - a restartable `() => ManagedStream<T>` factory (reference-counted 0 <-> 1:
 *   opens a fresh source when the first subscriber attaches, closes it as soon
 *   as the last subscriber detaches, and reopens on subsequent subscriptions).
 */
export function broadcast<T>(
  sourceOrFactory: ManagedStream<T> | (() => ManagedStream<T>),
  options?: BroadcastOptions<T>
): Broadcaster<T> {
  const maxBuffered = resolveMaxBuffered(options?.maxBuffered);
  const onDrop = options?.onDrop;
  const preserve = options?.preserve;
  const refCounted = typeof sourceOrFactory === "function";
  const fixedSource = refCounted ? undefined : sourceOrFactory;

  const consumers = new Set<BroadcastConsumer<T>>();
  const drainingConsumers = new Set<BroadcastConsumer<T>>();
  const pendingClosures = new Set<Promise<void>>();
  let activeRun: PumpRun<T> | undefined;
  let closingRun: Promise<void> | undefined;
  let pendingLaunch = false;
  let fixedTerminated = false;
  let fixedTerminalError: unknown;
  let closed = false;

  // End + drop every current consumer. Snapshot first so a consumer's cleanup
  // mutating the set mid-iteration can't skip anyone. Idempotent: a second call
  // after the set is cleared is a no-op.
  const closeConsumers = (error?: unknown, immediate = false) => {
    if (consumers.size === 0) {
      return;
    }
    const current = Array.from(consumers);
    consumers.clear();
    for (const consumer of current) {
      if (immediate) {
        consumer.closeImmediate();
      } else {
        consumer.end(error);
      }
    }
  };

  const trackClose = (closePromise: Promise<void>): Promise<void> => {
    const tracked = closePromise.catch(ignoreCleanupError).finally(() => {
      pendingClosures.delete(tracked);
    });
    pendingClosures.add(tracked);
    return tracked;
  };

  const stopRun = (run: PumpRun<T>): Promise<void> => {
    run.stopped = true;
    if (activeRun === run) {
      activeRun = undefined;
    }
    const closing = trackClose(
      run.source
        .close()
        .catch(ignoreCleanupError)
        .then(() => run.pump.catch(ignoreCleanupError))
    );
    if (refCounted) {
      closingRun = closing;
      closing.finally(() => {
        if (closingRun === closing) {
          closingRun = undefined;
        }
      });
    }
    return closing;
  };

  const releaseSourceIfIdle = (): Promise<void> => {
    if (!refCounted || consumers.size > 0 || !activeRun) {
      return Promise.resolve();
    }
    return stopRun(activeRun);
  };

  const fanOut = (value: T): void => {
    for (const consumer of Array.from(consumers)) {
      consumer.deliver(value);
    }
  };

  // Drain each consumer independently before reporting EOF or an upstream
  // error, so fast readers finish immediately without waiting on slow peers
  // and queued unbounded items are delivered before an upstream error lands.
  // Keeping each consumer in `drainingConsumers` lets `close()` cancel immediately.
  const finishConsumer = (
    consumer: BroadcastConsumer<T>,
    error?: unknown
  ): void => {
    drainingConsumers.add(consumer);
    consumer
      .drain()
      .catch(ignoreCleanupError)
      .finally(() => {
        drainingConsumers.delete(consumer);
        if (!closed) {
          consumer.end(error);
        }
      });
  };

  const finishRun = (run: PumpRun<T>, error?: unknown): void => {
    if (closed || run.stopped || activeRun !== run) {
      return;
    }
    activeRun = undefined;
    if (!refCounted) {
      fixedTerminated = true;
      fixedTerminalError = error ?? fixedTerminalError;
    }
    // Snapshot and detach `run`'s consumers BEFORE draining so any consumer
    // subscribing during async drain starts a fresh run instead of being
    // terminated (and leaving its run orphaned) by this run's cleanup.
    const doomed = Array.from(consumers);
    consumers.clear();
    for (const consumer of doomed) {
      finishConsumer(consumer, error);
    }
  };

  const launchPump = (): void => {
    if (
      closed ||
      activeRun ||
      consumers.size === 0 ||
      (!refCounted && fixedTerminated)
    ) {
      return;
    }
    const source = refCounted
      ? sourceOrFactory()
      : (fixedSource as ManagedStream<T>);
    const run: PumpRun<T> = {
      pump: Promise.resolve(),
      source,
      stopped: false,
    };
    activeRun = run;

    run.pump = (async () => {
      try {
        for await (const value of source) {
          if (closed || run.stopped) {
            return;
          }
          fanOut(value);
        }
        finishRun(run);
      } catch (error) {
        finishRun(run, error);
      }
    })();
  };

  const startPump = (): void => {
    if (closed || activeRun || (!refCounted && fixedTerminated)) {
      return;
    }
    // In ref-counted mode, wait for an in-flight previous source teardown to
    // settle before opening its replacement so single-slot producers never overlap.
    if (refCounted && closingRun) {
      if (pendingLaunch) {
        return;
      }
      pendingLaunch = true;
      const waitFor = closingRun;
      waitFor.finally(() => {
        pendingLaunch = false;
        if (closed || activeRun || consumers.size === 0) {
          return;
        }
        try {
          startPump();
        } catch (error) {
          closeConsumers(error);
        }
      });
      return;
    }
    launchPump();
  };

  const subscribeBounded = (limit: number): ManagedStream<T> => {
    const queue = createBoundedQueue<T>(limit, preserve);
    let droppedCount = 0;
    let attached = false;
    let disposed = false;

    const consumer: BroadcastConsumer<T> = {
      closeImmediate: () => {
        queue.close();
      },
      deliver: (value) => {
        const result = queue.push(value);
        if (result.evicted) {
          droppedCount += 1;
          onDrop?.(droppedCount, {
            limit,
            preserved: result.evictedPreserved,
          });
        }
      },
      drain: () => Promise.resolve(),
      end: (error) => {
        queue.end(error);
      },
    };

    const attach = () => {
      if (attached || disposed) {
        return;
      }
      attached = true;
      if (closed || (!refCounted && fixedTerminated)) {
        queue.end(fixedTerminalError);
        return;
      }
      consumers.add(consumer);
      try {
        startPump();
      } catch (error) {
        consumers.delete(consumer);
        disposed = true;
        queue.close();
        throw error;
      }
    };

    const closeConsumer = (): Promise<void> => {
      if (disposed) {
        return Promise.resolve();
      }
      disposed = true;
      const wasMember = consumers.delete(consumer);
      queue.close();
      return wasMember ? releaseSourceIfIdle() : Promise.resolve();
    };

    return {
      close: closeConsumer,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          try {
            attach();
          } catch (error) {
            return Promise.reject(error);
          }
          return queue.next();
        },
        return: async () => {
          await closeConsumer();
          return { value: undefined, done: true };
        },
      }),
    };
  };

  const subscribeUnbounded = (): ManagedStream<T> =>
    stream<T>((emit, end) => {
      if (closed || (!refCounted && fixedTerminated)) {
        end(fixedTerminalError);
        return;
      }
      let deliveries = Promise.resolve();
      const consumer: BroadcastConsumer<T> = {
        closeImmediate: () => {
          end();
        },
        // Chain each delivery off the previous one so a slow consumer's pending
        // emit doesn't block the broadcast pump or other consumers.
        deliver: (value) => {
          deliveries = deliveries.then(() =>
            emit(value).catch(() => {
              // consumer closed mid-emit; cleanup removes it from the set
            })
          );
        },
        drain: () => deliveries,
        end,
      };
      consumers.add(consumer);
      try {
        startPump();
      } catch (error) {
        consumers.delete(consumer);
        throw error;
      }
      return async () => {
        const wasMember = consumers.delete(consumer);
        if (wasMember) {
          await releaseSourceIfIdle();
        }
      };
    });

  return {
    subscribe(): ManagedStream<T> {
      return maxBuffered === undefined
        ? subscribeUnbounded()
        : subscribeBounded(maxBuffered);
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      fixedTerminated = true;
      fixedTerminalError = undefined;
      // End active and draining consumers immediately — a stalled subscriber's
      // in-flight delivery must not keep shutdown pending.
      closeConsumers(undefined, true);
      if (drainingConsumers.size > 0) {
        const draining = Array.from(drainingConsumers);
        drainingConsumers.clear();
        for (const consumer of draining) {
          consumer.closeImmediate();
        }
      }
      if (activeRun) {
        await stopRun(activeRun);
      } else if (fixedSource) {
        await fixedSource.close().catch(ignoreCleanupError);
      }
      if (pendingClosures.size > 0) {
        await Promise.allSettled(Array.from(pendingClosures));
      }
    },
  };
}

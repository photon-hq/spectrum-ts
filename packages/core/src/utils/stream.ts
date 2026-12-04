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

export interface BroadcastOptions {
  /**
   * Maximum unread items buffered per subscriber. When set, each subscriber
   * drains from a fixed-capacity drop-oldest ring buffer instead of an
   * unbounded delivery chain so a slow consumer cannot grow memory without
   * bound or stall faster siblings.
   */
  maxBuffered?: number;
  /** Invoked when a subscriber's buffer evicts an older unread item. */
  onDrop?: (droppedCount: number) => void;
}

interface QueueWaiter<T> {
  reject: (error: unknown) => void;
  resolve: (result: IteratorResult<T, undefined>) => void;
}

interface BoundedQueue<T> {
  close(): void;
  end(error?: unknown): void;
  next(): Promise<IteratorResult<T, undefined>>;
  /** Returns `false` when an older buffered item was evicted. */
  push(value: T): boolean;
}

const MAX_BROADCAST_BUFFER_LIMIT = 65_536;

const createBoundedQueue = <T>(capacity: number): BoundedQueue<T> => {
  const limit = Number.isFinite(capacity)
    ? Math.min(MAX_BROADCAST_BUFFER_LIMIT, Math.max(1, Math.floor(capacity)))
    : 1;
  const ring: (T | undefined)[] = new Array(limit);
  const waiters: QueueWaiter<T>[] = [];
  let head = 0;
  let size = 0;
  let ended = false;
  let closed = false;
  let hasTerminalError = false;
  let terminalError: unknown;

  const push = (value: T): boolean => {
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

  const next = (): Promise<IteratorResult<T, undefined>> => {
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (size > 0) {
      const value = ring[head] as T;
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

interface BroadcastConsumer<T> {
  closeImmediate(): void;
  deliver(value: T): void;
  drain(): Promise<void>;
  end(error?: unknown): void;
}

export function broadcast<T>(
  source: ManagedStream<T>,
  options?: BroadcastOptions
): Broadcaster<T> {
  const maxBuffered = options?.maxBuffered;
  const onDrop = options?.onDrop;
  const consumers = new Set<BroadcastConsumer<T>>();
  let pumping = false;
  let terminated = false;
  let terminalError: unknown;
  let pumpPromise: Promise<void> | undefined;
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

  const startPump = () => {
    if (pumping || terminated) {
      return;
    }
    pumping = true;
    pumpPromise = (async () => {
      try {
        for await (const value of source) {
          // close() may have terminated us mid-stream; stop fanning out.
          if (terminated) {
            break;
          }
          for (const consumer of Array.from(consumers)) {
            consumer.deliver(value);
          }
        }
        if (terminated) {
          // close() already ended consumers; don't wait on stalled deliveries.
          return;
        }
        terminated = true;
        // Natural EOF: wait for in-flight deliveries to drain before ending each
        // consumer so values queued just before EOF still reach them.
        await Promise.allSettled(
          Array.from(consumers, (consumer) => consumer.drain())
        );
        closeConsumers();
      } catch (error) {
        terminated = true;
        terminalError = error;
        closeConsumers(error);
      }
    })();
  };

  const subscribeBounded = (limit: number): ManagedStream<T> => {
    const queue = createBoundedQueue<T>(limit);
    let droppedCount = 0;
    let attached = false;
    let disposed = false;

    const consumer: BroadcastConsumer<T> = {
      closeImmediate: () => {
        queue.close();
      },
      deliver: (value) => {
        if (!queue.push(value)) {
          droppedCount += 1;
          onDrop?.(droppedCount);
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
      if (terminated || closed) {
        queue.end(terminalError);
        return;
      }
      consumers.add(consumer);
      startPump();
    };

    const closeConsumer = (): Promise<void> => {
      disposed = true;
      consumers.delete(consumer);
      queue.close();
      return Promise.resolve();
    };

    return {
      close: closeConsumer,
      [Symbol.asyncIterator]: () => {
        attach();
        return {
          next: () => queue.next(),
          return: async () => {
            await closeConsumer();
            return { value: undefined, done: true };
          },
        };
      },
    };
  };

  const subscribeUnbounded = (): ManagedStream<T> =>
    stream<T>((emit, end) => {
      if (terminated || closed) {
        end(terminalError);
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
      startPump();
      return () => {
        consumers.delete(consumer);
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
      // End consumers immediately — a stalled subscriber's in-flight delivery
      // must not keep shutdown pending. `terminated` is then the single source
      // of truth that stops the pump and prevents double-ending.
      terminated = true;
      closeConsumers(undefined, true);
      await source.close().catch(ignoreCleanupError);
      if (pumpPromise) {
        await pumpPromise.catch(ignoreCleanupError);
      }
    },
  };
}

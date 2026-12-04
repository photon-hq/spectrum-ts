import {
  flush,
  NO_MESSAGE_WAIT_MS,
  settleSoon,
  withinMs,
} from "@spectrum-ts/test-support/timing";
import { describe, expect, it, vi } from "vitest";
import {
  broadcast,
  type ManagedStream,
  mergeStreams,
  stream,
} from "@/utils/stream";

// Characterization tests for the semantics that make `mergeStreams` unsuitable
// for a source set that changes at runtime. `createStreamGroup` deliberately
// diverges on all three; see stream-group.test.ts for the opposite assertions.

const controllable = <T>() => {
  const queued: T[] = [];
  const waiters: {
    reject: (error: unknown) => void;
    resolve: (result: IteratorResult<T, undefined>) => void;
  }[] = [];
  let done = false;

  const close = (): Promise<void> => {
    done = true;
    for (const waiter of waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
    return Promise.resolve();
  };

  const source: ManagedStream<T> = {
    close,
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<T, undefined>> {
          const value = queued.shift();
          if (value !== undefined) {
            return Promise.resolve({ done: false, value });
          }
          if (done) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve, reject) => {
            waiters.push({ reject, resolve });
          });
        },
        return(): Promise<IteratorResult<T, undefined>> {
          return close().then(() => ({ done: true, value: undefined }));
        },
      };
    },
  };

  return {
    end: close,
    fail(error: unknown): void {
      const waiter = waiters.shift();
      waiter?.reject(error);
    },
    push(value: T): void {
      const waiter = waiters.shift();
      if (waiter) {
        waiter.resolve({ done: false, value });
      } else {
        queued.push(value);
      }
    },
    source,
  };
};

describe("stream", () => {
  it("runs setup lazily and cleans up on close", async () => {
    let started = false;
    let cleaned = false;
    let emitValue: ((value: string) => Promise<void>) | undefined;
    const managed = stream<string>((emit) => {
      started = true;
      emitValue = emit;
      return () => {
        cleaned = true;
      };
    });

    expect(started).toBe(false);

    const iterator = managed[Symbol.asyncIterator]();
    const pending = iterator.next();
    await flush();
    expect(started).toBe(true);

    const delivered = emitValue?.("first");
    expect((await pending).value).toBe("first");

    await managed.close();
    expect(cleaned).toBe(true);
    await settleSoon(delivered);
  });
});

describe("mergeStreams", () => {
  it("ends immediately when given no sources", async () => {
    const merged = mergeStreams<string>([]);
    const iterator = merged[Symbol.asyncIterator]();

    expect((await iterator.next()).done).toBe(true);
  });

  it("ends once every source has ended", async () => {
    const a = controllable<string>();
    const b = controllable<string>();
    const merged = mergeStreams([a.source, b.source]);
    const iterator = merged[Symbol.asyncIterator]();

    a.push("a1");
    expect((await iterator.next()).value).toBe("a1");

    a.end();
    const pending = iterator.next();
    // One source ending is not enough — the merge represents all of them.
    expect(await withinMs(pending, NO_MESSAGE_WAIT_MS)).toBe("timeout");

    b.end();
    expect((await pending).done).toBe(true);
  });

  it("ends the whole merge when a single source fails", async () => {
    const a = controllable<string>();
    const b = controllable<string>();
    const merged = mergeStreams([a.source, b.source]);
    const iterator = merged[Symbol.asyncIterator]();

    b.push("b1");
    expect((await iterator.next()).value).toBe("b1");

    const failure = new Error("boom");
    a.fail(failure);

    await expect(iterator.next()).rejects.toThrow("boom");
  });
});

describe("broadcast (bounded mode)", () => {
  it("caps unread items per slow subscriber, invokes onDrop, and keeps fast siblings unblocked", async () => {
    const src = controllable<number>();
    const onDrop = vi.fn();
    const broadcaster = broadcast(src.source, { maxBuffered: 3, onDrop });

    const fast = broadcaster.subscribe()[Symbol.asyncIterator]();
    const slow = broadcaster.subscribe()[Symbol.asyncIterator]();

    // Prime both subscribers.
    const fastFirst = fast.next();
    const slowFirst = slow.next();
    src.push(0);
    expect((await fastFirst).value).toBe(0);
    expect((await slowFirst).value).toBe(0);

    // Push 10 items while fast drains all of them and slow is stalled.
    const fastSeen: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const nextFast = fast.next();
      src.push(i);
      fastSeen.push((await nextFast).value as number);
    }
    expect(fastSeen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // Natural EOF drains only the 3 newest retained items for the slow consumer.
    src.end();
    const slowSeen: number[] = [];
    for (;;) {
      const next = await slow.next();
      if (next.done) {
        break;
      }
      slowSeen.push(next.value);
    }
    expect(slowSeen).toEqual([8, 9, 10]);
    expect(onDrop).toHaveBeenCalledTimes(7);
    expect(onDrop).toHaveBeenLastCalledWith(7);

    await broadcaster.close();
  });

  it("unblocks parked bounded subscribers immediately on broadcaster.close()", async () => {
    const src = controllable<string>();
    const broadcaster = broadcast(src.source, { maxBuffered: 2 });
    const iter = broadcaster.subscribe()[Symbol.asyncIterator]();

    const parked = iter.next();
    await flush();

    await broadcaster.close();
    expect((await parked).done).toBe(true);
  });
});

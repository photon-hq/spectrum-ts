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
    expect(onDrop).toHaveBeenLastCalledWith(7, { limit: 3, preserved: false });

    await broadcaster.close();
  });

  it("validates maxBuffered and treats Infinity as unbounded", async () => {
    const src = controllable<number>();
    expect(() => broadcast(src.source, { maxBuffered: 0 })).toThrow(RangeError);
    expect(() => broadcast(src.source, { maxBuffered: -5 })).toThrow(
      RangeError
    );
    expect(() => broadcast(src.source, { maxBuffered: Number.NaN })).toThrow(
      RangeError
    );
    expect(() =>
      broadcast(src.source, { maxBuffered: Number.NEGATIVE_INFINITY })
    ).toThrow(RangeError);

    const unbounded = broadcast(src.source, {
      maxBuffered: Number.POSITIVE_INFINITY,
    });
    const iter = unbounded.subscribe()[Symbol.asyncIterator]();
    const first = iter.next();
    src.push(1);
    src.push(2);
    src.push(3);
    src.end();

    const received: number[] = [(await first).value as number];
    for (;;) {
      const next = await iter.next();
      if (next.done) {
        break;
      }
      received.push(next.value);
    }
    expect(received).toEqual([1, 2, 3]);
    await unbounded.close();
  });

  it("evicts non-preserved items first and never lets non-preserved items evict preserved items", async () => {
    interface Entry {
      readonly critical: boolean;
      readonly id: string;
    }
    const src = controllable<Entry>();
    const drops: { count: number; preserved: boolean }[] = [];
    const broadcaster = broadcast(src.source, {
      maxBuffered: 3,
      preserve: (entry) => entry.critical,
      onDrop: (count, info) => {
        drops.push({ count, preserved: info.preserved });
      },
    });

    const iter = broadcaster.subscribe()[Symbol.asyncIterator]();
    const prime = iter.next();
    src.push({ id: "init", critical: false });
    expect((await prime).value).toEqual({ id: "init", critical: false });

    // 1 critical + 4 ordinary items into capacity 3 -> critical item survives
    // and retains exact FIFO ordering ahead of the 2 newest ordinary items.
    src.push({ id: "err-1", critical: true });
    src.push({ id: "ok-1", critical: false });
    src.push({ id: "ok-2", critical: false });
    src.push({ id: "ok-3", critical: false });
    src.push({ id: "ok-4", critical: false });

    // Fill all 3 slots with critical items, then send another ordinary item
    // (must be dropped without touching critical items), then send a 4th
    // critical item (must evict the oldest critical item with preserved: true).
    src.push({ id: "err-2", critical: true });
    src.push({ id: "err-3", critical: true });
    src.push({ id: "ok-5", critical: false });
    src.push({ id: "err-4", critical: true });
    src.end();
    // Let the broadcast pump drain all pushed items while consumer stays stalled.
    await flush();

    const received: Entry[] = [];
    for (;;) {
      const next = await iter.next();
      if (next.done) {
        break;
      }
      received.push(next.value);
    }

    expect(received).toEqual([
      { id: "err-2", critical: true },
      { id: "err-3", critical: true },
      { id: "err-4", critical: true },
    ]);
    // Only the final eviction (err-1 displaced by err-4) evicted a preserved item.
    expect(drops.filter((d) => d.preserved)).toHaveLength(1);
    expect(drops.at(-1)?.preserved).toBe(true);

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

describe("broadcast (0 <-> 1 reference-counted factory mode)", () => {
  it("opens source lazily on first iteration, closes when last subscriber detaches, and reopens on next subscription", async () => {
    const runs: ReturnType<typeof controllable<string>>[] = [];
    let closedRuns = 0;

    const factory = vi.fn(() => {
      const ctrl = controllable<string>();
      const originalClose = ctrl.source.close;
      const wrapped: ManagedStream<string> = {
        ...ctrl.source,
        close: async () => {
          closedRuns += 1;
          await originalClose();
        },
      };
      runs.push(ctrl);
      return wrapped;
    });

    const broadcaster = broadcast(factory, { maxBuffered: 4 });

    // Subscribing or requesting an iterator without pulling does not start the source.
    const subA = broadcaster.subscribe();
    const subB = broadcaster.subscribe();
    const iterA = subA[Symbol.asyncIterator]();
    const iterB = subB[Symbol.asyncIterator]();
    expect(factory).not.toHaveBeenCalled();

    const a1 = iterA.next();
    const b1 = iterB.next();
    expect(factory).toHaveBeenCalledTimes(1);
    runs[0]?.push("v1");
    expect((await a1).value).toBe("v1");
    expect((await b1).value).toBe("v1");

    // Closing subA keeps source 0 alive for subB.
    await iterA.return?.();
    expect(closedRuns).toBe(0);

    const b2 = iterB.next();
    runs[0]?.push("v2");
    expect((await b2).value).toBe("v2");

    // Closing the last subscriber tears down source 0 immediately (1 -> 0).
    await iterB.return?.();
    expect(closedRuns).toBe(1);

    // A later subscription re-opens a fresh source (0 -> 1) on first next().
    const iterC = broadcaster.subscribe()[Symbol.asyncIterator]();
    expect(factory).toHaveBeenCalledTimes(1);
    const c1 = iterC.next();
    expect(factory).toHaveBeenCalledTimes(2);
    runs[1]?.push("v3");
    expect((await c1).value).toBe("v3");

    await broadcaster.close();
    expect(closedRuns).toBe(2);
  });

  it("does not kill a new subscriber or leak its run when a previous ref-counted run finishes draining after natural EOF", async () => {
    const runs: ReturnType<typeof controllable<string>>[] = [];
    let closedRuns = 0;

    const factory = vi.fn(() => {
      const ctrl = controllable<string>();
      const originalClose = ctrl.source.close;
      const wrapped: ManagedStream<string> = {
        ...ctrl.source,
        close: async () => {
          closedRuns += 1;
          await originalClose();
        },
      };
      runs.push(ctrl);
      return wrapped;
    });

    // Unbounded ref-counted broadcaster where consumer A's `drain()` stays
    // parked until consumer A pulls its second item after EOF.
    const broadcaster = broadcast(factory);
    const iterA = broadcaster.subscribe()[Symbol.asyncIterator]();
    const a1 = iterA.next();
    runs[0]?.push("run1-v1");
    expect((await a1).value).toBe("run1-v1");

    // Push a second item and end run1 while iterA has NOT pulled it yet:
    // `finishRun(run1)` now clears `activeRun` and awaits `iterA.drain()`.
    runs[0]?.push("run1-v2");
    runs[0]?.end();
    await flush();

    // Consumer B subscribes during run1's async drain, starting run2.
    const iterB = broadcaster.subscribe()[Symbol.asyncIterator]();
    const b1 = iterB.next();
    expect(factory).toHaveBeenCalledTimes(2);

    // Now finish draining iterA so `finishRun(run1)` resumes to completion.
    expect((await iterA.next()).value).toBe("run1-v2");
    expect((await iterA.next()).done).toBe(true);
    await flush();

    // Consumer B MUST still be alive on run2 and receive values cleanly.
    runs[1]?.push("run2-v1");
    expect((await b1).value).toBe("run2-v1");

    // Closing consumer B tears down run2 (1 -> 0, no leaked orphan run).
    await iterB.return?.();
    expect(closedRuns).toBe(1);

    await broadcaster.close();
  });

  it("clears a fixed source terminal error once broadcaster.close() is called", async () => {
    const src = controllable<string>();
    const broadcaster = broadcast(src.source);
    const iter1 = broadcaster.subscribe()[Symbol.asyncIterator]();
    const p1 = iter1.next();
    await flush();
    src.fail(new Error("upstream boom"));
    await expect(p1).rejects.toThrow("upstream boom");

    await broadcaster.close();
    const iter2 = broadcaster.subscribe()[Symbol.asyncIterator]();
    expect((await iter2.next()).done).toBe(true);
  });

  it("finishes fast unbounded subscribers at EOF independently of a stalled peer", async () => {
    const src = controllable<string>();
    const broadcaster = broadcast(src.source);
    const fast = broadcaster.subscribe()[Symbol.asyncIterator]();
    const slow = broadcaster.subscribe()[Symbol.asyncIterator]();

    const f1 = fast.next();
    const s1 = slow.next();
    src.push("v1");
    expect((await f1).value).toBe("v1");
    expect((await s1).value).toBe("v1");

    // Push final item and end: fast pulls v2 + EOF while slow stays paused.
    src.push("v2");
    src.end();

    expect((await fast.next()).value).toBe("v2");
    expect(await withinMs(fast.next(), 500)).toBe("resolved");
    expect((await fast.next()).done).toBe(true);

    // Slow subscriber still drains v2 then sees EOF when it resumes.
    expect((await slow.next()).value).toBe("v2");
    expect((await slow.next()).done).toBe(true);
    await broadcaster.close();
  });

  it("delivers queued unbounded items before reporting an upstream error", async () => {
    const src = controllable<number>();
    const broadcaster = broadcast(src.source);
    const iter = broadcaster.subscribe()[Symbol.asyncIterator]();

    const p1 = iter.next();
    src.push(1);
    expect((await p1).value).toBe(1);

    // Push 2 and 3, then fail upstream while consumer has not pulled 2 yet.
    src.push(2);
    src.push(3);
    await flush();
    src.fail(new Error("after-three"));
    await flush();

    expect((await iter.next()).value).toBe(2);
    expect((await iter.next()).value).toBe(3);
    await expect(iter.next()).rejects.toThrow("after-three");
    await broadcaster.close();
  });

  it("closes a bounded subscription when the factory throws so a second next() resolves done", async () => {
    let calls = 0;
    const broadcaster = broadcast(
      () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("factory boom");
        }
        const ctrl = controllable<string>();
        ctrl.push("recovered");
        ctrl.end();
        return ctrl.source;
      },
      { maxBuffered: 4 }
    );

    const failedIter = broadcaster.subscribe()[Symbol.asyncIterator]();
    await expect(failedIter.next()).rejects.toThrow("factory boom");
    expect((await failedIter.next()).done).toBe(true);

    // A fresh subscription retries the factory cleanly.
    const freshIter = broadcaster.subscribe()[Symbol.asyncIterator]();
    expect((await freshIter.next()).value).toBe("recovered");
    expect((await freshIter.next()).done).toBe(true);
    await broadcaster.close();
  });

  it("waits for an async previous source close before opening its ref-counted replacement", async () => {
    const order: string[] = [];
    let releaseFirstClose!: () => void;
    const runs: ReturnType<typeof controllable<string>>[] = [];

    const factory = vi.fn(() => {
      const idx = runs.length + 1;
      order.push(`open-${idx}`);
      const ctrl = controllable<string>();
      const origClose = ctrl.source.close;
      runs.push(ctrl);
      return {
        ...ctrl.source,
        close: async () => {
          order.push(`close-start-${idx}`);
          if (idx === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstClose = resolve;
            });
          }
          await origClose();
          order.push(`close-end-${idx}`);
        },
      };
    });

    const broadcaster = broadcast(factory, { maxBuffered: 4 });
    const iter1 = broadcaster.subscribe()[Symbol.asyncIterator]();
    const p1 = iter1.next();
    runs[0]?.push("a");
    expect((await p1).value).toBe("a");

    // Start closing iter1 (blocks in close-start-1), then immediately subscribe iter2.
    const closing1 = iter1.return?.();
    await flush();
    const iter2 = broadcaster.subscribe()[Symbol.asyncIterator]();
    const p2 = iter2.next();
    await flush();

    // Replacement source must NOT open while source 1 is still closing.
    expect(factory).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["open-1", "close-start-1"]);

    releaseFirstClose();
    await closing1;
    await flush();

    expect(factory).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["open-1", "close-start-1", "close-end-1", "open-2"]);
    runs[1]?.push("b");
    expect((await p2).value).toBe("b");

    await broadcaster.close();
  });
});

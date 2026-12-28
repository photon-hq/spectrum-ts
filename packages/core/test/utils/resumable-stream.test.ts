import { flush, withinMs } from "@spectrum-ts/test-support/timing";
import { describe, expect, it } from "vitest";
import type { CursorPersistenceOptions } from "@/utils/cursor-persistence";
import type { CursorStore } from "@/utils/cursor-store";
import {
  type CloseableAsyncIterable,
  PERSISTENT_FAILURE_ERROR_THRESHOLD,
  type ResumableStreamItem,
  resumableOrderedStream,
} from "@/utils/resumable-stream";

type Item = ResumableStreamItem<string>;

const DIGITS_ONLY = /^\d+$/;

class FakeCursorError extends Error {
  constructor() {
    super("unknown cursor");
    this.name = "FakeCursorError";
  }
}

const isFakeCursorError = (error: unknown): boolean =>
  error instanceof FakeCursorError;

const item = (id: string, value: string): Item => ({
  cursor: id,
  id,
  values: [value],
});

const gate = () => {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

// Scripted live session: yields `events`, then throws, ends naturally, or
// parks until close() (mirroring a gRPC stream that settles when aborted).
const liveSession = (
  events: Item[],
  outcome: "throw" | "end" | "pending",
  error?: () => unknown
): CloseableAsyncIterable<Item> => {
  const parked = gate();
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
      if (outcome === "throw") {
        throw error?.() ?? new Error("live drop");
      }
      if (outcome === "pending") {
        await parked.opened;
      }
    },
    close: () => parked.open(),
  };
};

const emptyCatchUp = async function* (): AsyncGenerator<Item> {
  // no missed events
};

// A source whose first pull fails (optionally after `ready` resolves) — a
// plain iterator object because a yield-less generator trips lint useYield.
const failingSource = (
  makeError: () => unknown,
  ready: Promise<void> = Promise.resolve()
): CloseableAsyncIterable<Item> => ({
  [Symbol.asyncIterator]: () => ({
    next: async () => {
      await ready;
      throw makeError();
    },
  }),
});

interface FixtureConfig {
  bufferLimit?: number;
  cursor?: CursorPersistenceOptions;
  fetchMissed?: (call: number, cursor: string) => AsyncIterable<Item>;
  initialRetryDelayMs?: number;
  isCursorRejectedError?: (error: unknown) => boolean;
  jitter?: (delayMs: number) => number;
  live: (
    call: number,
    cursor: string | undefined
  ) => CloseableAsyncIterable<Item>;
  maxRetryDelayMs?: number;
  onCursorRejected?: (cursor: string, error: unknown) => unknown;
  processMissed?: (event: Item) => Promise<Item>;
  recover?: (error: unknown, failureCount: number) => Promise<void> | void;
  recoverTimeoutMs?: number;
}

const buildStream = (config: FixtureConfig) => {
  const delays: number[] = [];
  const liveCalls: (string | undefined)[] = [];
  const fetchCalls: string[] = [];
  const received: string[] = [];

  const source = resumableOrderedStream<Item, Item, string>({
    bufferLimit: config.bufferLimit,
    cursor: config.cursor,
    fetchMissed: (cursor) => {
      fetchCalls.push(cursor);
      return (config.fetchMissed ?? (() => emptyCatchUp()))(
        fetchCalls.length,
        cursor
      );
    },
    initialRetryDelayMs: config.initialRetryDelayMs ?? 1,
    isCursorRejectedError: config.isCursorRejectedError,
    jitter:
      config.jitter ??
      ((delayMs) => {
        delays.push(delayMs);
        return 0;
      }),
    maxRetryDelayMs: config.maxRetryDelayMs ?? 8,
    onCursorRejected: config.onCursorRejected,
    processLive: (event) => Promise.resolve(event),
    processMissed: config.processMissed ?? ((event) => Promise.resolve(event)),
    recover: config.recover,
    recoverTimeoutMs: config.recoverTimeoutMs,
    subscribeLive: (cursor) => {
      liveCalls.push(cursor);
      return config.live(liveCalls.length, cursor);
    },
  });

  const ended = (async () => {
    try {
      for await (const value of source) {
        received.push(value);
      }
      return "done" as const;
    } catch {
      return "error" as const;
    }
  })();

  return {
    close: () => source.close(),
    delays,
    ended,
    fetchCalls,
    liveCalls,
    received,
  };
};

// Yields through the timer queue (not just the check phase) so the stream's
// jittered setTimeout backoff sleeps get a chance to fire between turns.
const waitUntil = async (condition: () => boolean): Promise<void> => {
  const maxTurns = 500;
  for (let turn = 0; turn < maxTurns && !condition(); turn += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (!condition()) {
    throw new Error("waitUntil: condition not met");
  }
};

describe("resumableOrderedStream", () => {
  it("reconnects through catch-up after a transient live error without duplicates", async () => {
    const fx = buildStream({
      fetchMissed: () =>
        (async function* (): AsyncGenerator<Item> {
          yield item("2", "v2"); // replay of the already-delivered event
          yield item("3", "v3");
        })(),
      live: (call) =>
        call === 1
          ? liveSession([item("1", "v1"), item("2", "v2")], "throw")
          : liveSession([item("4", "v4")], "pending"),
    });

    await waitUntil(() => fx.received.includes("v4"));
    expect(fx.received).toEqual(["v1", "v2", "v3", "v4"]);
    expect(fx.liveCalls).toEqual([undefined, "2"]);
    expect(fx.fetchCalls).toEqual(["2"]);
    expect(fx.delays).toEqual([1]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("drops the cursor and resumes live when catch-up rejects it", async () => {
    const fx = buildStream({
      fetchMissed: () => failingSource(() => new FakeCursorError()),
      isCursorRejectedError: isFakeCursorError,
      live: (call) => {
        if (call === 1) {
          return liveSession([item("1", "v1"), item("2", "v2")], "throw");
        }
        if (call === 2) {
          return liveSession([], "pending");
        }
        // Reuses a previously delivered id: must be re-delivered because the
        // dedup state is cleared along with the rejected cursor.
        return liveSession(
          [{ cursor: "9", id: "2", values: ["v2-again"] }],
          "pending"
        );
      },
    });

    await waitUntil(() => fx.received.includes("v2-again"));
    expect(fx.received).toEqual(["v1", "v2", "v2-again"]);
    expect(fx.liveCalls).toEqual([undefined, "2", undefined]);
    expect(fx.fetchCalls).toEqual(["2"]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("keeps the cursor when a live error matches the cursor-rejection predicate", async () => {
    const fx = buildStream({
      isCursorRejectedError: isFakeCursorError,
      live: (call) =>
        call === 1
          ? liveSession([item("1", "v1")], "throw", () => new FakeCursorError())
          : liveSession([], "pending"),
    });

    await waitUntil(() => fx.fetchCalls.length === 1);
    expect(fx.fetchCalls).toEqual(["1"]);
    expect(fx.liveCalls).toEqual([undefined, "1"]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("keeps the cursor when the catch-up live pump fails with a predicate-matching error", async () => {
    const gateLive = gate();
    const gateFetch = gate();
    const fx = buildStream({
      fetchMissed: (call) =>
        call === 1
          ? (async function* (): AsyncGenerator<Item> {
              yield item("2", "v2");
              await gateFetch.opened;
              yield item("3", "v3");
            })()
          : emptyCatchUp(),
      isCursorRejectedError: isFakeCursorError,
      live: (call) => {
        if (call === 1) {
          return liveSession([item("1", "v1")], "throw");
        }
        if (call === 2) {
          return failingSource(() => new FakeCursorError(), gateLive.opened);
        }
        return liveSession([], "pending");
      },
    });

    await waitUntil(() => fx.received.includes("v2"));
    gateLive.open();
    await flush();
    gateFetch.open();
    await waitUntil(() => fx.liveCalls.length === 3);
    // The live error surfaced mid-replay must not clear the cursor, which has
    // already advanced past the replayed event.
    expect(fx.liveCalls).toEqual([undefined, "1", "2"]);
    expect(fx.fetchCalls).toEqual(["1", "2"]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("does not treat processMissed failures as cursor rejection", async () => {
    let processCalls = 0;
    const fx = buildStream({
      fetchMissed: () =>
        (async function* (): AsyncGenerator<Item> {
          yield item("2", "v2");
        })(),
      isCursorRejectedError: isFakeCursorError,
      live: (call) =>
        call === 1
          ? liveSession([item("1", "v1")], "throw")
          : liveSession([], "pending"),
      processMissed: (event) => {
        processCalls += 1;
        if (processCalls === 1) {
          return Promise.reject(new FakeCursorError());
        }
        return Promise.resolve(event);
      },
    });

    await waitUntil(() => fx.received.includes("v2"));
    expect(fx.fetchCalls).toEqual(["1", "1"]);
    expect(fx.received).toEqual(["v1", "v2"]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("never ends the stream on persistent errors", async () => {
    let attempts = 0;
    const fx = buildStream({
      live: () => {
        attempts += 1;
        return failingSource(() => new Error("unauthenticated"));
      },
    });

    await waitUntil(() => attempts >= PERSISTENT_FAILURE_ERROR_THRESHOLD + 2);
    expect(await withinMs(fx.ended, 20)).toBe("timeout");
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("doubles the delay to the cap and resets after recovery", async () => {
    const fx = buildStream({
      live: (call) => {
        if (call <= 5) {
          return liveSession([], "throw");
        }
        if (call === 6) {
          return liveSession([item("1", "v1")], "throw");
        }
        return liveSession([], "pending");
      },
    });

    await waitUntil(() => fx.delays.length === 6);
    expect(fx.delays).toEqual([1, 2, 4, 8, 8, 1]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("close() interrupts a long backoff sleep promptly", async () => {
    const fx = buildStream({
      initialRetryDelayMs: 60_000,
      jitter: (delayMs) => delayMs,
      live: () => liveSession([], "throw"),
      maxRetryDelayMs: 60_000,
    });

    await waitUntil(() => fx.liveCalls.length === 1);
    await flush();
    expect(await withinMs(fx.close(), 200)).toBe("resolved");
    expect(await fx.ended).toBe("done");
  });

  it("close() during catch-up replay ends cleanly", async () => {
    const fx = buildStream({
      fetchMissed: () =>
        (async function* (): AsyncGenerator<Item> {
          let next = 2;
          for (;;) {
            yield item(String(next), `v${next}`);
            next += 1;
            await flush();
          }
        })(),
      live: (call) =>
        call === 1
          ? liveSession([item("1", "v1")], "throw")
          : liveSession([], "pending"),
    });

    await waitUntil(() => fx.received.length >= 5);
    expect(await withinMs(fx.close(), 200)).toBe("resolved");
    expect(await fx.ended).toBe("done");
  });

  it("recovers from live-buffer overflow during catch-up", async () => {
    const gateFetch = gate();
    const fx = buildStream({
      bufferLimit: 1,
      fetchMissed: (call) =>
        call === 1
          ? (async function* (): AsyncGenerator<Item> {
              await gateFetch.opened;
              yield item("2", "v2");
            })()
          : emptyCatchUp(),
      live: (call) => {
        if (call === 1) {
          return liveSession([item("1", "v1")], "throw");
        }
        if (call === 2) {
          return liveSession([item("2", "v2"), item("3", "v3")], "pending");
        }
        return liveSession([item("4", "v4")], "pending");
      },
    });

    await waitUntil(() => fx.liveCalls.length === 2);
    await flush();
    gateFetch.open();
    await waitUntil(() => fx.received.includes("v4"));
    expect(fx.liveCalls).toEqual([undefined, "1", "1"]);
    expect(fx.fetchCalls).toEqual(["1", "1"]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("reconnects with catch-up after the live stream ends naturally", async () => {
    const fx = buildStream({
      fetchMissed: () =>
        (async function* (): AsyncGenerator<Item> {
          yield item("2", "v2");
        })(),
      live: (call) =>
        call === 1
          ? liveSession([item("1", "v1")], "end")
          : liveSession([], "pending"),
    });

    await waitUntil(() => fx.received.includes("v2"));
    expect(fx.liveCalls).toEqual([undefined, "1"]);
    expect(fx.fetchCalls).toEqual(["1"]);
    expect(fx.delays).toEqual([1]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("runs recover once at the persistent-failure threshold and resumes after it heals", async () => {
    let healed = false;
    const recoverAt: number[] = [];
    const fx = buildStream({
      // Reject every reconnect (server rejecting a stale token) until recover
      // "re-mints" it; then the next reconnect succeeds.
      live: () =>
        healed
          ? liveSession([item("1", "ok")], "pending")
          : liveSession([], "throw", () => new Error("Invalid credentials")),
      recover: (_error, failureCount) => {
        recoverAt.push(failureCount);
        healed = true;
      },
    });

    await waitUntil(() => fx.received.includes("ok"));
    // Fired exactly once, at the threshold — not on every prior failure.
    expect(recoverAt).toEqual([PERSISTENT_FAILURE_ERROR_THRESHOLD]);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("throttles recover to once per threshold window while failures persist", async () => {
    const recoverAt: number[] = [];
    const fx = buildStream({
      live: () =>
        liveSession([], "throw", () => new Error("Invalid credentials")),
      recover: (_error, failureCount) => {
        recoverAt.push(failureCount);
      },
    });

    await waitUntil(() => recoverAt.length >= 2);
    // Never before the threshold; re-armed exactly one window later.
    expect(recoverAt[0]).toBe(PERSISTENT_FAILURE_ERROR_THRESHOLD);
    expect(recoverAt[1]).toBe(PERSISTENT_FAILURE_ERROR_THRESHOLD * 2);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("does not let a hung recover hook freeze the reconnect loop", async () => {
    let recoverCalls = 0;
    const fx = buildStream({
      recoverTimeoutMs: 5,
      live: () =>
        liveSession([], "throw", () => new Error("Invalid credentials")),
      // Never settles — must time out instead of blocking retries / close().
      recover: () =>
        new Promise<void>(() => {
          recoverCalls += 1;
        }),
    });

    // The loop keeps making new live attempts past the first recover (so the
    // hung hook did not park the loop), and close() still resolves.
    await waitUntil(
      () => fx.liveCalls.length >= PERSISTENT_FAILURE_ERROR_THRESHOLD + 3
    );
    expect(recoverCalls).toBeGreaterThanOrEqual(1);
    await fx.close();
    expect(await fx.ended).toBe("done");
  });

  it("loads a persisted async cursor on startup, catches up missed events, and persists advances across restarts", async () => {
    const backing = new Map<string, string>();
    const store: CursorStore = {
      get: async (key) => backing.get(key) ?? null,
      set: async (key, value) => {
        backing.set(key, value);
      },
      delete: async (key) => {
        backing.delete(key);
      },
    };

    // Process 1: cold start (store returns null) → live-only, persists "10".
    const first = buildStream({
      cursor: { key: "stream-1", store },
      live: () => liveSession([item("10", "first-live")], "pending"),
    });
    await waitUntil(() => first.received.includes("first-live"));
    await first.close();
    expect(await first.ended).toBe("done");
    expect(first.fetchCalls).toEqual([]);
    expect(backing.get("stream-1")).toBe("10");

    // Process 2: restarts with the same store → catches up from "10" before live.
    const second = buildStream({
      cursor: { key: "stream-1", store },
      async *fetchMissed() {
        yield item("11", "missed-offline");
      },
      live: () => liveSession([item("12", "after-restart")], "pending"),
    });
    await waitUntil(() => second.received.includes("after-restart"));
    await second.close();
    expect(await second.ended).toBe("done");

    expect(second.fetchCalls).toEqual(["10"]);
    expect(second.liveCalls).toEqual(["10"]);
    expect(second.received).toEqual(["missed-offline", "after-restart"]);
    expect(backing.get("stream-1")).toBe("12");
  });

  it("coalesces rapid cursor advances into serialized monotonic writes and flushes on close", async () => {
    const writes: string[] = [];
    const firstWriteGate = gate();
    const store: CursorStore = {
      get: () => undefined,
      set: async (_key, value) => {
        writes.push(value);
        if (writes.length === 1) {
          await firstWriteGate.opened;
        }
      },
    };

    const fx = buildStream({
      cursor: { key: "burst", store },
      live: () =>
        liveSession(
          [item("1", "a"), item("2", "b"), item("3", "c"), item("4", "d")],
          "pending"
        ),
    });

    await waitUntil(() => fx.received.length === 4);
    expect(writes).toEqual(["1"]);

    // Unblock the first write while closing — close() must flush the latest "4"
    // without writing intermediate stale values "2" or "3".
    const closing = fx.close();
    firstWriteGate.open();
    await closing;
    expect(await fx.ended).toBe("done");

    expect(writes).toEqual(["1", "4"]);
  });

  it("retries persisting the latest cursor during close after a transient save failure", async () => {
    let attempts = 0;
    let stored: string | undefined;
    const store: CursorStore = {
      get: () => undefined,
      set: async (_key, value) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("redis blip");
        }
        stored = value;
      },
    };

    const fx = buildStream({
      cursor: { key: "retry-on-close", store },
      live: () => liveSession([item("7", "hello")], "pending"),
    });

    await waitUntil(() => fx.received.includes("hello"));
    await waitUntil(() => attempts === 1);
    expect(stored).toBeUndefined();

    await fx.close();
    expect(await fx.ended).toBe("done");
    expect(attempts).toBe(2);
    expect(stored).toBe("7");
  });

  it("does not advance or persist the cursor for an item blocked in emit when close() runs", async () => {
    const backing = new Map<string, string>();
    const store: CursorStore = {
      get: (key) => backing.get(key),
      set: (key, value) => {
        backing.set(key, value);
      },
    };

    const source = resumableOrderedStream<Item, Item, string>({
      cursor: { key: "shutdown-gap", store },
      fetchMissed: () => emptyCatchUp(),
      initialRetryDelayMs: 1,
      jitter: () => 0,
      processLive: (event) => Promise.resolve(event),
      processMissed: (event) => Promise.resolve(event),
      subscribeLive: () =>
        liveSession(
          [item("1", "delivered"), item("2", "not-consumed")],
          "pending"
        ),
    });

    const iter = source[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first).toEqual({ done: false, value: "delivered" });
    // Pulling the second item settles emit("1") (persisting cursor "1") and
    // parks item "2" inside emit("2") until a third pull.
    const second = await iter.next();
    expect(second).toEqual({ done: false, value: "not-consumed" });
    await flush();

    // Consumer shuts down before acknowledging item "2": cursor must remain "1".
    await source.close();
    expect(backing.get("shutdown-gap")).toBe("1");
  });

  it("deletes rejected cursors in order, notifies onCursorRejected safely, and resumes live", async () => {
    const ops: string[] = [];
    const firstSaveGate = gate();
    const rejected: { cursor: string; error: unknown }[] = [];
    const store: CursorStore = {
      get: () => "50",
      set: async (_key, value) => {
        ops.push(`set:${value}`);
        if (value === "51") {
          await firstSaveGate.opened;
        }
      },
      delete: async () => {
        ops.push("delete");
      },
    };

    const fx = buildStream({
      cursor: { key: "reject-key", store },
      isCursorRejectedError: isFakeCursorError,
      onCursorRejected: async (cursor, error) => {
        rejected.push({ cursor, error });
        throw new Error("observer exploded");
      },
      async *fetchMissed() {
        yield item("51", "partial");
        throw new FakeCursorError();
      },
      live: (call) =>
        call === 1
          ? liveSession([], "pending")
          : liveSession([item("90", "recovered")], "pending"),
    });

    await waitUntil(() => rejected.length === 1);
    expect(rejected[0]?.cursor).toBe("50");
    expect(rejected[0]?.error).toBeInstanceOf(FakeCursorError);

    // Release the in-flight save of "51": delete must run after it, followed by
    // the new live cursor "90" once recovered.
    firstSaveGate.open();
    await waitUntil(() => fx.received.includes("recovered"));
    await fx.close();
    expect(await fx.ended).toBe("done");

    expect(ops).toEqual(["set:51", "delete", "set:90"]);
  });

  it("bounds hung store loads/flushes and falls back to live on invalid or failing loads", async () => {
    // 1. Failing load falls back to live without breaking delivery.
    const failingStore: CursorStore = {
      get: () => Promise.reject(new Error("db offline")),
      set: () => {
        throw new Error("sync write fail");
      },
    };
    const fxFail = buildStream({
      cursor: { key: "k", store: failingStore },
      live: () => liveSession([item("1", "still-works")], "pending"),
    });
    await waitUntil(() => fxFail.received.includes("still-works"));
    await fxFail.close();
    expect(await fxFail.ended).toBe("done");
    expect(fxFail.fetchCalls).toEqual([]);

    // 2. Invalid cursor is ignored and falls back to live.
    const invalidStore: CursorStore = {
      get: () => "not-a-number",
      set: () => undefined,
    };
    const fxInvalid = buildStream({
      cursor: {
        isValidCursor: (c) => DIGITS_ONLY.test(c),
        key: "k",
        store: invalidStore,
      },
      live: () => liveSession([item("2", "live-after-invalid")], "pending"),
    });
    await waitUntil(() => fxInvalid.received.includes("live-after-invalid"));
    await fxInvalid.close();
    expect(fxInvalid.fetchCalls).toEqual([]);

    // 3. Hung load times out cleanly and falls back to live; hung flush does not hang close().
    const hungStore: CursorStore = {
      get: () => new Promise<string | undefined>(() => {}),
      set: () => new Promise<void>(() => {}),
    };
    const fxHung = buildStream({
      cursor: {
        flushTimeoutMs: 15,
        key: "k",
        loadTimeoutMs: 15,
        store: hungStore,
      },
      live: () => liveSession([item("3", "after-timeout")], "pending"),
    });
    await waitUntil(() => fxHung.received.includes("after-timeout"));
    expect(await withinMs(fxHung.close(), 500)).toBe("resolved");
    expect(await fxHung.ended).toBe("done");

    // 4. close() while initial load is pending settles immediately (does not wait for loadTimeoutMs).
    const slowLoadStore: CursorStore = {
      get: () => new Promise<string | undefined>(() => {}),
      set: () => undefined,
    };
    const fxCancel = buildStream({
      cursor: {
        key: "k",
        loadTimeoutMs: 10_000,
        store: slowLoadStore,
      },
      live: () => liveSession([], "pending"),
    });
    await flush();
    expect(await withinMs(fxCancel.close(), 500)).toBe("resolved");
    expect(await fxCancel.ended).toBe("done");

    // 5. close() while startup catch-up is hung cancels immediately and does not hang shutdown.
    let missedClosed = false;
    const fxHungMissed = buildStream({
      cursor: {
        key: "k",
        store: { get: () => "50", set: () => undefined },
      },
      fetchMissed: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<Item>>(() => {}),
        }),
        close: () => {
          missedClosed = true;
        },
      }),
      live: () => liveSession([], "pending"),
    });
    await waitUntil(() => fxHungMissed.fetchCalls.length === 1);
    expect(await withinMs(fxHungMissed.close(), 500)).toBe("resolved");
    expect(await fxHungMissed.ended).toBe("done");
    expect(missedClosed).toBe(true);
  });

  it("throttles high-traffic cursor writes with leading+trailing coalescing and flushes final cursor immediately on close", async () => {
    const writes: string[] = [];
    const store: CursorStore = {
      get: () => undefined,
      set: (_key, value) => {
        writes.push(value);
      },
    };

    const burst = Array.from({ length: 1000 }, (_, i) =>
      item(String(i + 1), `m-${i + 1}`)
    );
    const fx = buildStream({
      cursor: { key: "high-volume", persistIntervalMs: 250, store },
      live: () => liveSession(burst, "pending"),
    });

    await waitUntil(() => fx.received.length === 1000);
    // Leading write fires immediately; remaining 999 events stay throttled
    // rather than hammering the store 1000 times.
    expect(writes.length).toBeLessThan(10);
    expect(writes[0]).toBe("1");

    // close() cancels the throttle timer and flushes the final cursor immediately.
    expect(await withinMs(fx.close(), 200)).toBe("resolved");
    expect(await fx.ended).toBe("done");
    expect(writes.at(-1)).toBe("1000");
  });
});

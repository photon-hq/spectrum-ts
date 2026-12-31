import { stubCloud } from "@spectrum-ts/test-support/cloud";
import {
  encodeEvent,
  makePresence,
  PRESENCE_PLATFORM,
} from "@spectrum-ts/test-support/fusor";
import { baseConfig } from "@spectrum-ts/test-support/platform";
import { withinMs } from "@spectrum-ts/test-support/timing";
import { describe, expect, it, vi } from "vitest";
import z from "zod";
import { definePlatform } from "@/platform/define";
import type {
  EventBufferPolicy,
  EventChannelDeclaration,
  PlatformDef,
  PlatformInstance,
} from "@/platform/types";
import { Spectrum, type SpectrumInstance } from "@/spectrum";
import { stream } from "@/utils/stream";

stubCloud();

interface TestStatusEvent {
  readonly id: string;
  readonly state: "sent" | "failed";
}

const makeEventProvider = <const Name extends string>(
  name: Name,
  buffer?: EventBufferPolicy<TestStatusEvent>
) => {
  const activePushers = new Set<(value: TestStatusEvent) => Promise<void>>();
  let closedCount = 0;

  const producer = vi.fn(() =>
    stream<TestStatusEvent>((emit) => {
      activePushers.add(emit);
      return () => {
        activePushers.delete(emit);
        closedCount += 1;
      };
    })
  );

  const platform = definePlatform(name, {
    config: z.object({}),
    lifecycle: {
      createClient: () => Promise.resolve({}),
    },
    user: {
      resolve: async ({ input }) => ({ id: input.userID }),
    },
    space: {
      create: async ({ input }) => ({ id: input.users[0]?.id ?? "space-1" }),
    },
    messages: () =>
      stream<never>(() => {
        // idle message stream
      }),
    events: {
      status: buffer ? { producer, buffer } : producer,
    },
    send: () => Promise.resolve(undefined),
  });

  return {
    getClosedCount: () => closedCount,
    platform,
    producer,
    push: async (event: TestStatusEvent) => {
      for (const emit of Array.from(activePushers)) {
        await emit(event);
      }
    },
  };
};

// Compile-time regression guard: unparameterized `SpectrumInstance` and a
// `PlatformInstance` whose `events` map is wildcard `Record<string, ...>` must
// NOT inherit a `[key: string]` index signature (otherwise misspelled properties
// like `app.messsages` or `inst.messsages` would silently typecheck).
type WildcardEventsDef = Omit<PlatformDef, "events"> & {
  events?: Record<string, EventChannelDeclaration>;
};
const assertStrictDefaultTypes = (
  app: SpectrumInstance,
  inst: PlatformInstance<WildcardEventsDef>
): [unknown, unknown] => [
  // @ts-expect-error misspelled property must remain a compile error
  app.messsages,
  // @ts-expect-error unknown property must remain a compile error
  inst.messsages,
];

describe("custom platform events (lazy subscription, multi-subscriber, ref-counting & teardown)", () => {
  it("preserves strict property checking on unparameterized SpectrumInstance and PlatformInstance", () => {
    expect(typeof assertStrictDefaultTypes).toBe("function");
  });

  it("does not invoke events producers eagerly when narrowing platform(app) or reading the property", async () => {
    const { platform, producer } = makeEventProvider("lazy_event_platform");
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    expect(Object.keys(instance)).toContain("status");
    // Even reading the property returns a stateless facade without opening the source.
    expect(instance.status).toBe(instance.status);
    expect(app.status).toBe(app.status);
    expect(producer).not.toHaveBeenCalled();

    await app.stop();
    expect(producer).not.toHaveBeenCalled();
  });

  it("shares one producer across platform.<event> and app.<event>, supports concurrent subscribers, and tags app.<event>", async () => {
    const { getClosedCount, platform, producer, push } = makeEventProvider(
      "shared_event_platform"
    );
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    expect(producer).not.toHaveBeenCalled();

    // Two concurrent consumers on `instance.status` + two on `app.status`.
    const instIter1 = instance.status[Symbol.asyncIterator]();
    const instIter2 = instance.status[Symbol.asyncIterator]();
    const appIter1 = app.status[Symbol.asyncIterator]();
    const appIter2 = app.status[Symbol.asyncIterator]();

    const p1 = instIter1.next();
    const p2 = instIter2.next();
    const p3 = appIter1.next();
    const p4 = appIter2.next();

    // All four share one underlying producer invocation.
    expect(producer).toHaveBeenCalledTimes(1);

    await push({ id: "msg-1", state: "failed" });

    // Every subscriber receives the same event independently (no stealing).
    expect((await p1).value).toEqual({ id: "msg-1", state: "failed" });
    expect((await p2).value).toEqual({ id: "msg-1", state: "failed" });
    expect((await p3).value).toEqual({
      id: "msg-1",
      state: "failed",
      platform: "shared_event_platform",
    });
    expect((await p4).value).toEqual({
      id: "msg-1",
      state: "failed",
      platform: "shared_event_platform",
    });

    // Breaking out of one consumer leaves sibling consumers alive.
    await instIter1.return?.();
    await appIter1.return?.();
    expect(getClosedCount()).toBe(0);

    const p2Next = instIter2.next();
    const p4Next = appIter2.next();
    await push({ id: "msg-2", state: "sent" });
    expect((await p2Next).value).toEqual({ id: "msg-2", state: "sent" });
    expect((await p4Next).value).toEqual({
      id: "msg-2",
      state: "sent",
      platform: "shared_event_platform",
    });

    // Closing the remaining consumers releases the upstream producer (1 -> 0).
    await instIter2.return?.();
    await appIter2.return?.();
    expect(getClosedCount()).toBe(1);

    // Re-iterating after `break` opens a fresh producer (0 -> 1) and delivers.
    const instAgain = instance.status[Symbol.asyncIterator]();
    const appAgain = app.status[Symbol.asyncIterator]();
    const againInst = instAgain.next();
    const againApp = appAgain.next();
    expect(producer).toHaveBeenCalledTimes(2);

    await push({ id: "msg-3", state: "failed" });
    expect((await againInst).value).toEqual({ id: "msg-3", state: "failed" });
    expect((await againApp).value).toEqual({
      id: "msg-3",
      state: "failed",
      platform: "shared_event_platform",
    });

    await app.stop();
    expect(getClosedCount()).toBe(2);
  });

  it("closes an instance-only platform.<event> stream promptly on app.stop()", async () => {
    const { getClosedCount, platform, push } = makeEventProvider(
      "stop_event_platform"
    );
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    const iter = instance.status[Symbol.asyncIterator]();
    const first = iter.next();

    await push({ id: "msg-1", state: "sent" });
    expect((await first).value).toEqual({ id: "msg-1", state: "sent" });

    const parkedNext = iter.next();
    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    expect((await parkedNext).done).toBe(true);
    expect(getClosedCount()).toBe(1);
  });

  it("throws when reading or iterating platform.<event> or app.<event> after app.stop() without breaking Promise.resolve(app)", async () => {
    const { platform } = makeEventProvider("stopped_event_platform");
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });
    const instance = platform(app);
    // Cache facades prior to stop() to also test post-stop iteration on cached refs.
    const cachedInst = instance.status;
    const cachedApp = app.status;

    await app.stop();

    expect(() => instance.status).toThrow(
      'Spectrum instance has been stopped; cannot subscribe to "stopped_event_platform" event "status"'
    );
    expect(() => cachedInst[Symbol.asyncIterator]()).toThrow(
      'Spectrum instance has been stopped; cannot subscribe to "stopped_event_platform" event "status"'
    );
    expect(() => app.status).toThrow(
      'Spectrum instance has been stopped; cannot subscribe to event "status"'
    );
    expect(() => cachedApp[Symbol.asyncIterator]()).toThrow(
      'Spectrum instance has been stopped; cannot subscribe to event "status"'
    );
    // `app.then` and undeclared properties return undefined cleanly (no fake
    // AsyncIterable facade cached or thrown on stopped instances).
    expect((app as unknown as Record<string, unknown>).then).toBeUndefined();
    expect(
      (app as unknown as Record<string, unknown>).undeclaredEvent
    ).toBeUndefined();
    expect(await Promise.resolve(app)).toBe(app);
  });

  it("keeps unbuffered custom events lossless by default", async () => {
    const { platform, push } = makeEventProvider("lossless_event_platform");
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    const slowIter = instance.status[Symbol.asyncIterator]();
    const fastIter = app.status[Symbol.asyncIterator]();

    const slow0 = slowIter.next();
    const fast0 = fastIter.next();
    await push({ id: "e-0", state: "sent" });
    expect((await slow0).value).toEqual({ id: "e-0", state: "sent" });
    expect((await fast0).value).toMatchObject({ id: "e-0" });

    // Burst 1100 events (>1024): without a buffer policy, slow consumer retains all of them.
    for (let i = 1; i <= 1100; i += 1) {
      const nextFast = fastIter.next();
      await push({ id: `e-${i}`, state: "sent" });
      expect((await nextFast).value).toMatchObject({ id: `e-${i}` });
    }

    expect((await slowIter.next()).value).toEqual({ id: "e-1", state: "sent" });
    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
  });

  it("applies per-channel buffer policy with priority preservation without stalling fast siblings", async () => {
    const { platform, push } = makeEventProvider("bounded_event_platform", {
      maxBuffered: 4,
      preserve: (event) => event.state === "failed",
    });
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    const slowIter = instance.status[Symbol.asyncIterator]();
    const fastIter = app.status[Symbol.asyncIterator]();

    // Prime both subscribers.
    const slow0 = slowIter.next();
    const fast0 = fastIter.next();
    await push({ id: "e-0", state: "sent" });
    expect((await slow0).value).toEqual({ id: "e-0", state: "sent" });
    expect((await fast0).value).toMatchObject({
      id: "e-0",
      platform: "bounded_event_platform",
    });

    // Push a critical failure early, then flood 20 ordinary `sent` events while
    // slow stays stalled and fast drains every event.
    const events: TestStatusEvent[] = [
      { id: "e-fail-1", state: "failed" },
      ...Array.from(
        { length: 20 },
        (_, idx): TestStatusEvent => ({
          id: `e-sent-${idx + 1}`,
          state: "sent",
        })
      ),
    ];
    for (const ev of events) {
      const nextFast = fastIter.next();
      await push(ev);
      expect((await nextFast).value).toMatchObject({ id: ev.id });
    }

    // Slow consumer retained capacity 4: the preserved failure + 3 newest sent events.
    const slowRetained: TestStatusEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await slowIter.next();
      if (!res.done) {
        slowRetained.push(res.value);
      }
    }
    expect(slowRetained).toEqual([
      { id: "e-fail-1", state: "failed" },
      { id: "e-sent-18", state: "sent" },
      { id: "e-sent-19", state: "sent" },
      { id: "e-sent-20", state: "sent" },
    ]);

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
  });

  it("supports typed fusor custom events and keeps fusor queues alive across consumer break + re-iteration", async () => {
    const presence = makePresence();
    const app = await Spectrum({
      ...baseConfig,
      providers: [presence.config({})],
    });

    const inst = presence(app);
    const instIter1 = inst.presence[Symbol.asyncIterator]();
    const appIter1 = app.presence[Symbol.asyncIterator]();
    const instNext1 = instIter1.next();
    const appNext1 = appIter1.next();

    const firstRes = await app.webhook(
      {
        headers: {},
        body: encodeEvent(
          PRESENCE_PLATFORM,
          JSON.stringify({ type: "presence", user: "bob" })
        ),
      },
      () => undefined
    );
    expect(firstRes.status).toBe(200);

    expect((await instNext1).value).toEqual({ user: "bob", online: true });
    expect((await appNext1).value).toEqual({
      user: "bob",
      online: true,
      platform: PRESENCE_PLATFORM,
    });

    // Breaking out of ALL Fusor custom event consumers must NOT permanently close
    // the underlying Fusor AsyncQueue.
    await instIter1.return?.();
    await appIter1.return?.();

    const instIter2 = inst.presence[Symbol.asyncIterator]();
    const appIter2 = app.presence[Symbol.asyncIterator]();
    const instNext2 = instIter2.next();
    const appNext2 = appIter2.next();

    const secondRes = await app.webhook(
      {
        headers: {},
        body: encodeEvent(
          PRESENCE_PLATFORM,
          JSON.stringify({ type: "presence", user: "alice" })
        ),
      },
      () => undefined
    );
    expect(secondRes.status).toBe(200);

    expect((await instNext2).value).toEqual({ user: "alice", online: true });
    expect((await appNext2).value).toEqual({
      user: "alice",
      online: true,
      platform: PRESENCE_PLATFORM,
    });

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    expect((await instIter2.next()).done).toBe(true);
  });

  it("does not allow custom events to overwrite framework instance or Spectrum methods", async () => {
    const colliding = definePlatform("colliding_event_platform", {
      config: z.object({}),
      lifecycle: { createClient: () => Promise.resolve({}) },
      user: { resolve: async ({ input }) => ({ id: input.userID }) },
      space: {
        create: async ({ input }) => ({ id: input.users[0]?.id ?? "s" }),
      },
      messages: () => stream<never>(() => undefined),
      events: {
        edit: () => stream<string>(() => undefined),
        getMessage: () => stream<string>(() => undefined),
        opaque: () =>
          stream<unknown>((emit, end) => {
            emit({ id: "opaque-1" }).then(() => end());
          }),
        ping: () =>
          stream<string>((emit, end) => {
            emit("pong").then(() => end());
          }),
        fnEvent: () =>
          stream<() => string>((emit, end) => {
            emit(() => "called").then(() => end());
          }),
        stop: () => stream<string>(() => undefined),
        // biome-ignore lint/suspicious/noThenProperty: intentionally tests reserved `then` collision
        then: () => stream<string>(() => undefined),
        webhook: () => stream<string>(() => undefined),
      },
      send: () => Promise.resolve(undefined),
    });

    const app = await Spectrum({
      ...baseConfig,
      providers: [colliding.config({})],
    });
    const inst = colliding(app);

    // Framework methods & thenable safety remain intact on both surfaces.
    expect(typeof inst.getMessage).toBe("function");
    expect(typeof app.edit).toBe("function");
    expect(typeof app.stop).toBe("function");
    expect(typeof app.webhook).toBe("function");
    expect("stop" in inst).toBe(false);
    expect("edit" in inst).toBe(false);
    expect("then" in inst).toBe(false);
    expect("webhook" in inst).toBe(false);
    expect(await Promise.resolve(app)).toBe(app);

    // Primitive payload on `app.ping` is wrapped under `{ platform, payload }`.
    const pingIter = app.ping[Symbol.asyncIterator]();
    const pingResult = await pingIter.next();
    expect(pingResult.done).toBe(false);
    if (!pingResult.done) {
      const wrapped: {
        readonly platform: "colliding_event_platform";
        readonly payload: string;
      } = pingResult.value;
      expect(wrapped).toEqual({
        platform: "colliding_event_platform",
        payload: "pong",
      });
    }

    // Callable payload on `app.fnEvent` is typed and delivered as `{ platform, payload }`.
    const fnIter = app.fnEvent[Symbol.asyncIterator]();
    const fnResult = await fnIter.next();
    expect(fnResult.done).toBe(false);
    if (!fnResult.done) {
      const wrappedFn: {
        readonly platform: "colliding_event_platform";
        readonly payload: () => string;
      } = fnResult.value;
      expect(wrappedFn.platform).toBe("colliding_event_platform");
      expect(wrappedFn.payload()).toBe("called");
    }

    // `unknown` payload does not require a `payload` wrapper key at the type level.
    const opaqueIter = app.opaque[Symbol.asyncIterator]();
    const opaqueResult = await opaqueIter.next();
    expect(opaqueResult.done).toBe(false);
    if (!opaqueResult.done) {
      const opaqueEvent: {
        readonly platform: "colliding_event_platform";
        [key: string]: unknown;
      } = opaqueResult.value;
      expect(opaqueEvent).toEqual({
        id: "opaque-1",
        platform: "colliding_event_platform",
      });
    }

    await app.stop();
    // `Promise.resolve(app)` remains safe after `stop()` even when a provider declared `events.then`.
    expect(await Promise.resolve(app)).toBe(app);
  });

  it("exits break and app.stop() promptly for a custom event AsyncIterable without return()", async () => {
    const noReturnPlatform = definePlatform("no_return_event_platform", {
      config: z.object({}),
      lifecycle: { createClient: () => Promise.resolve({}) },
      user: { resolve: async ({ input }) => ({ id: input.userID }) },
      space: {
        create: async ({ input }) => ({ id: input.users[0]?.id ?? "space-1" }),
      },
      messages: () =>
        stream<never>(() => {
          // idle
        }),
      events: {
        tick: (): AsyncIterable<{ readonly n: number }> => ({
          [Symbol.asyncIterator]: () => {
            let sent = false;
            return {
              next: () => {
                if (!sent) {
                  sent = true;
                  return Promise.resolve({ done: false, value: { n: 1 } });
                }
                return new Promise(() => undefined);
              },
            };
          },
        }),
      },
      send: () => Promise.resolve(undefined),
    });

    const app = await Spectrum({
      ...baseConfig,
      providers: [noReturnPlatform.config({})],
    });
    const inst = noReturnPlatform(app);

    const seen: number[] = [];
    expect(
      await withinMs(
        (async () => {
          for await (const item of inst.tick) {
            seen.push(item.n);
            break;
          }
        })(),
        1000
      )
    ).toBe("resolved");
    expect(seen).toEqual([1]);
    expect(await withinMs(app.stop(), 1000)).toBe("resolved");
  });
});

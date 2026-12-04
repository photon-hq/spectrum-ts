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
import type { PlatformDef, PlatformInstance } from "@/platform/types";
import { Spectrum, type SpectrumInstance } from "@/spectrum";
import { stream } from "@/utils/stream";

stubCloud();

interface TestStatusEvent {
  readonly id: string;
  readonly state: "sent" | "failed";
}

const makeEventProvider = <const Name extends string>(name: Name) => {
  const pushers: ((value: TestStatusEvent) => Promise<void>)[] = [];
  let closedCount = 0;

  const producer = vi.fn(() =>
    stream<TestStatusEvent>((emit) => {
      pushers.push(emit);
      return () => {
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
      status: producer,
    },
    send: () => Promise.resolve(undefined),
  });

  return {
    getClosedCount: () => closedCount,
    platform,
    producer,
    push: async (event: TestStatusEvent) => {
      for (const emit of pushers) {
        await emit(event);
      }
    },
  };
};

// Compile-time regression guard: unparameterized `SpectrumInstance` and
// `PlatformInstance<AnyPlatformDef>` must NOT inherit a `[key: string]` index
// signature from `AnyPlatformDef["events"]` (otherwise misspelled properties
// like `app.messsages` would silently typecheck as `AsyncIterable<any>`).
const assertStrictDefaultTypes = (
  app: SpectrumInstance,
  inst: PlatformInstance<PlatformDef>
): [unknown, unknown] => [
  // @ts-expect-error misspelled property must remain a compile error
  app.messsages,
  // @ts-expect-error unknown property must remain a compile error
  inst.messsages,
];

describe("custom platform events (lazy subscription, broadcast & teardown)", () => {
  it("preserves strict property checking on unparameterized SpectrumInstance and PlatformInstance", () => {
    expect(typeof assertStrictDefaultTypes).toBe("function");
  });
  it("does not invoke events producers eagerly when narrowing platform(app)", async () => {
    const { platform, producer } = makeEventProvider("lazy_event_platform");
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    expect(Object.keys(instance)).toContain("status");
    expect(producer).not.toHaveBeenCalled();

    await app.stop();
    expect(producer).not.toHaveBeenCalled();
  });

  it("lazily starts once, shares broadcast between platform.<event> and app.<event>, and tags app.<event>", async () => {
    const { platform, producer, push } = makeEventProvider(
      "shared_event_platform"
    );
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });

    const instance = platform(app);
    expect(producer).not.toHaveBeenCalled();

    // Accessing the property multiple times reuses the cached iterable.
    const firstRef = instance.status;
    const secondRef = instance.status;
    expect(firstRef).toBe(secondRef);
    expect(producer).toHaveBeenCalledTimes(1);

    const instanceIter = instance.status[Symbol.asyncIterator]();
    const appIter = app.status[Symbol.asyncIterator]();
    const instanceNext = instanceIter.next();
    const appNext = appIter.next();

    // Consuming both surfaces invokes the producer only once.
    expect(producer).toHaveBeenCalledTimes(1);

    await push({ id: "msg-1", state: "failed" });

    const instanceResult = await instanceNext;
    const appResult = await appNext;

    expect(instanceResult.done).toBe(false);
    expect(instanceResult.value).toEqual({ id: "msg-1", state: "failed" });
    expect("platform" in (instanceResult.value as object)).toBe(false);

    expect(appResult.done).toBe(false);
    expect(appResult.value).toEqual({
      id: "msg-1",
      state: "failed",
      platform: "shared_event_platform",
    });

    await app.stop();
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

  it("throws when subscribing to platform.<event> after app.stop()", async () => {
    const { platform } = makeEventProvider("stopped_event_platform");
    const app = await Spectrum({
      ...baseConfig,
      providers: [platform.config({})],
    });
    const instance = platform(app);
    await app.stop();

    expect(() => instance.status).toThrow(
      'Spectrum instance has been stopped; cannot subscribe to "stopped_event_platform" event "status"'
    );
  });

  it("caps unread events per slow custom-event subscriber without stalling fast siblings", async () => {
    const { platform, push } = makeEventProvider("bounded_event_platform");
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

    // Flood 1200 events while fast drains every event and slow stays stalled.
    for (let i = 1; i <= 1200; i += 1) {
      const nextFast = fastIter.next();
      await push({ id: `e-${i}`, state: "failed" });
      expect((await nextFast).value).toMatchObject({ id: `e-${i}` });
    }

    // Slow consumer only retained the bounded newest window (1024 items).
    const firstRetained = await slowIter.next();
    expect(firstRetained.done).toBe(false);
    expect(firstRetained.value).toEqual({
      id: "e-177",
      state: "failed",
    });

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
  });

  it("supports typed fusor custom events on both platform.<event> and app.<event>", async () => {
    const presence = makePresence();
    const app = await Spectrum({
      ...baseConfig,
      providers: [presence.config({})],
    });

    const inst = presence(app);
    const instIter = inst.presence[Symbol.asyncIterator]();
    const appIter = app.presence[Symbol.asyncIterator]();
    const instNext = instIter.next();
    const appNext = appIter.next();

    const result = await app.webhook(
      {
        headers: {},
        body: encodeEvent(
          PRESENCE_PLATFORM,
          JSON.stringify({ type: "presence", user: "bob" })
        ),
      },
      () => undefined
    );
    expect(result.status).toBe(200);

    const instEvent = await instNext;
    const appEvent = await appNext;
    expect(instEvent.done).toBe(false);
    expect(instEvent.value).toEqual({ user: "bob", online: true });
    expect(appEvent.done).toBe(false);
    expect(appEvent.value).toEqual({
      user: "bob",
      online: true,
      platform: PRESENCE_PLATFORM,
    });

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    expect((await instIter.next()).done).toBe(true);
  });

  it("does not allow a custom event to overwrite framework instance methods like getMessage", async () => {
    const colliding = definePlatform("colliding_event_platform", {
      config: z.object({}),
      lifecycle: { createClient: () => Promise.resolve({}) },
      user: { resolve: async ({ input }) => ({ id: input.userID }) },
      space: {
        create: async ({ input }) => ({ id: input.users[0]?.id ?? "s" }),
      },
      messages: () => stream<never>(() => undefined),
      events: {
        getMessage: () => stream<string>(() => undefined),
        opaque: () =>
          stream<unknown>((emit, end) => {
            emit({ id: "opaque-1" }).then(() => end());
          }),
        ping: () =>
          stream<string>((emit, end) => {
            emit("pong").then(() => end());
          }),
      },
      send: () => Promise.resolve(undefined),
    });

    const app = await Spectrum({
      ...baseConfig,
      providers: [colliding.config({})],
    });
    const inst = colliding(app);

    // Framework method remains callable, not replaced by an AsyncIterable.
    expect(typeof inst.getMessage).toBe("function");

    // Primitive payload on `app.ping` is wrapped under `{ platform, payload }`
    // at both runtime and type level.
    const pingIter = app.ping[Symbol.asyncIterator]();
    const pingResult = await pingIter.next();
    expect(pingResult.done).toBe(false);
    if (!pingResult.done) {
      const wrapped: { platform: "colliding_event_platform"; payload: string } =
        pingResult.value;
      expect(wrapped).toEqual({
        platform: "colliding_event_platform",
        payload: "pong",
      });
    }

    // `unknown` payload does not require a `payload` wrapper key at the type level.
    const opaqueIter = app.opaque[Symbol.asyncIterator]();
    const opaqueResult = await opaqueIter.next();
    expect(opaqueResult.done).toBe(false);
    if (!opaqueResult.done) {
      const opaqueEvent: {
        platform: "colliding_event_platform";
        [key: string]: unknown;
      } = opaqueResult.value;
      expect(opaqueEvent).toEqual({
        id: "opaque-1",
        platform: "colliding_event_platform",
      });
    }

    await app.stop();
  });
});

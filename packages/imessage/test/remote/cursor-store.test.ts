import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdvancedIMessage,
  type CatchUpEvent,
  createGrpcClient,
  type MessageEvent,
  ValidationError,
} from "@photon-ai/advanced-imessage/grpc";
import {
  type CursorStore,
  cloud,
  fileCursorStore,
  type ProjectData,
  Spectrum,
} from "@spectrum-ts/core";
import { stubCloud } from "@spectrum-ts/test-support/cloud";
import { makeQueue } from "@spectrum-ts/test-support/platform";
import { flush } from "@spectrum-ts/test-support/timing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type IMessageCursorGap, imessage } from "@/index";
import { notifyLineAttached, setLineId } from "@/lines";
import { IDLE_WATERMARK_LAG_MS } from "@/remote/cursor";
import { messages } from "@/remote/stream";
import { configSchema, type RemoteClient } from "@/types";

vi.mock("@photon-ai/advanced-imessage/grpc", async (original) => ({
  ...(await original<typeof import("@photon-ai/advanced-imessage/grpc")>()),
  createGrpcClient: vi.fn(),
}));

stubCloud();

const tempDirs: string[] = [];
const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "spectrum-imessage-cursor-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  vi.mocked(createGrpcClient).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  stubCloud();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const PROJECT: ProjectData = {
  id: "proj",
  name: "Test",
  slug: "test",
  profile: {},
};

const EXPLICIT_CURSOR_KEY_PATTERN = /^imessage:explicit-[0-9a-f]{16}:messages$/;

const makeResource = <T>() => {
  const subscriptions: { event(event: T): void }[] = [];
  const subscribeEvents = vi.fn(() => {
    const queue = makeQueue<T>();
    let closed = false;
    const source = (async function* () {
      for await (const frame of queue.iter) {
        if (closed) {
          return;
        }
        yield frame;
      }
    })();
    subscriptions.push({
      event: (event) => queue.push(event),
    });
    return Object.assign(source, {
      close: () => {
        closed = true;
        queue.close();
      },
    });
  });
  return { subscribeEvents, subscriptions };
};

const makeClient = (phone = "+15550100") => {
  const messagesResource = makeResource<MessageEvent>();
  const catchUp = vi.fn<(since: number) => AsyncIterable<CatchUpEvent>>(
    async function* () {
      // empty by default
    }
  );
  const entry: RemoteClient = {
    phone,
    client: {
      messages: messagesResource,
      polls: makeResource<never>(),
      groups: makeResource<never>(),
      close: vi.fn(async () => undefined),
      events: { catchUp },
    } as unknown as AdvancedIMessage,
  };
  return { entry, messages: messagesResource, catchUp };
};

const inboundMessage = (sequence: number, text: string): MessageEvent =>
  ({
    type: "message.received",
    sequence,
    chatGuid: "iMessage;-;+15550111",
    isFromMe: false,
    occurredAt: new Date(1_700_000_000_000 + sequence),
    message: {
      guid: `msg-${sequence}`,
      chatGuids: ["iMessage;-;+15550111"],
      content: { text, attachments: [], formatting: [], mentions: [] },
      dateCreated: new Date(1_700_000_000_000 + sequence),
      isFromMe: false,
      sender: { address: "+15550111" },
    },
  }) as unknown as MessageEvent;

const memoryStore = (initial?: Record<string, string>) => {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const store: CursorStore = {
    get: async (key) => data.get(key) ?? null,
    set: async (key, cursor) => {
      data.set(key, cursor);
    },
    delete: async (key) => {
      data.delete(key);
    },
  };
  return { data, store };
};

const waitUntil = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  if (!condition()) {
    throw new Error("waitUntil: condition not met");
  }
};

describe("iMessage cursorStore persistence", () => {
  it("validates cursorStore shape in configSchema", () => {
    expect(
      configSchema.safeParse({
        cursorStore: { get: () => undefined, set: () => undefined },
      }).success
    ).toBe(true);
    expect(
      configSchema.safeParse({
        cursorStore: {
          get: () => undefined,
          set: () => undefined,
          delete: () => undefined,
        },
      }).success
    ).toBe(true);
    const missingMethods = configSchema.safeParse({ cursorStore: {} });
    expect(missingMethods.success).toBe(false);
    if (!missingMethods.success) {
      expect(missingMethods.error.issues[0]?.message).toContain(
        "cursorStore must implement get(key) and set(key, cursor)"
      );
    }
    expect(
      configSchema.safeParse({
        cursorStore: {
          get: () => undefined,
          set: () => undefined,
          delete: "not-a-fn",
        },
      }).success
    ).toBe(false);
  });

  it("resumes shared-mode Cloud subscriptions across full Spectrum restarts with fileCursorStore", async () => {
    const dir = await makeTempDir();
    const cursorPath = join(dir, "imessage-cursors.json");

    vi.spyOn(cloud, "issueImessageTokens").mockResolvedValue({
      type: "shared",
      token: "shared-jwt",
      expiresIn: 900,
    });

    // Process 1: cold start receives seq 10 live and persists it to disk.
    const firstRemote = makeClient("shared");
    vi.mocked(createGrpcClient).mockReturnValueOnce(firstRemote.entry.client);

    const app1 = await Spectrum({
      projectId: "proj",
      projectSecret: "secret",
      telemetry: false,
      providers: [
        imessage.config({
          cursorStore: fileCursorStore(cursorPath),
        }),
      ],
    });
    const iter1 = app1.messages[Symbol.asyncIterator]();
    const next1 = iter1.next();
    await waitUntil(() => firstRemote.messages.subscriptions.length === 1);

    firstRemote.messages.subscriptions[0]?.event(
      inboundMessage(10, "before-restart")
    );
    const received1 = await next1;
    expect(received1.done).toBe(false);
    expect(received1.value?.[1].id).toBe("msg-10");
    await app1.stop();

    expect(firstRemote.catchUp).not.toHaveBeenCalled();
    expect(
      await fileCursorStore(cursorPath).get("imessage:proj:shared:messages")
    ).toBe("10");

    // Process 2: fresh Spectrum + fresh fileCursorStore catches up offline seq 11.
    const secondRemote = makeClient("shared");
    secondRemote.catchUp.mockImplementation(async function* (since) {
      if (since === 10) {
        yield inboundMessage(11, "while-offline") as CatchUpEvent;
      }
      yield { type: "catchup.complete", headSequence: 11 } as CatchUpEvent;
    });
    vi.mocked(createGrpcClient).mockReturnValueOnce(secondRemote.entry.client);

    const app2 = await Spectrum({
      projectId: "proj",
      projectSecret: "secret",
      telemetry: false,
      providers: [
        imessage.config({
          cursorStore: fileCursorStore(cursorPath),
        }),
      ],
    });
    const iter2 = app2.messages[Symbol.asyncIterator]();
    const next2 = iter2.next();
    await waitUntil(() => secondRemote.catchUp.mock.calls.length >= 1);

    const received2 = await next2;
    expect(received2.done).toBe(false);
    expect(received2.value?.[1].id).toBe("msg-11");
    await app2.stop();

    expect(secondRemote.catchUp).toHaveBeenCalledWith(10);
    expect(
      await fileCursorStore(cursorPath).get("imessage:proj:shared:messages")
    ).toBe("11");
  });

  it("isolates dedicated multi-line cursors by instanceId and catches up dynamically attached lines", async () => {
    const { data, store } = memoryStore({
      "imessage:proj:inst-a:messages": "100",
      "imessage:proj:inst-b:messages": "200",
    });

    const lineA = makeClient("+15550001");
    setLineId(lineA.entry, "inst-a");
    lineA.catchUp.mockImplementation(async function* () {
      yield inboundMessage(101, "offline-a") as CatchUpEvent;
      yield { type: "catchup.complete", headSequence: 101 } as CatchUpEvent;
    });

    const lineB = makeClient("+15550002");
    setLineId(lineB.entry, "inst-b");
    lineB.catchUp.mockImplementation(async function* () {
      yield inboundMessage(201, "offline-b") as CatchUpEvent;
      yield { type: "catchup.complete", headSequence: 201 } as CatchUpEvent;
    });

    const entries: RemoteClient[] = [lineA.entry];
    const source = messages(entries, PROJECT, undefined, undefined, {
      cursorStore: store,
    });

    const received: string[] = [];
    const draining = (async () => {
      for await (const msg of source) {
        received.push(msg.id);
      }
    })();

    await waitUntil(() => received.includes("msg-101"));
    expect(lineA.catchUp).toHaveBeenCalledWith(100);

    // Dynamically provision line B mid-run (mirrors Cloud token reconcile).
    entries.push(lineB.entry);
    notifyLineAttached(entries, lineB.entry);

    await waitUntil(() => received.includes("msg-201"));
    await source.close();
    await draining;

    expect(lineB.catchUp).toHaveBeenCalledWith(200);
    expect(data.get("imessage:proj:inst-a:messages")).toBe("101");
    expect(data.get("imessage:proj:inst-b:messages")).toBe("201");
  });

  it("uses deterministic keys across restarts for explicit clients without projectId", async () => {
    vi.stubEnv("SPECTRUM_PROJECT_ID", undefined);
    vi.stubEnv("SPECTRUM_PROJECT_SECRET", undefined);
    const { data, store } = memoryStore();

    const first = makeClient("+15550123");
    vi.mocked(createGrpcClient).mockReturnValueOnce(first.entry.client);

    const app1 = await Spectrum({
      telemetry: false,
      providers: [
        imessage.config({
          clients: {
            address: "line-1.imsg.photon.codes:443",
            token: "static-token",
            phone: "+15550123",
          },
          cursorStore: store,
        }),
      ],
    });
    const iter1 = app1.messages[Symbol.asyncIterator]();
    const next1 = iter1.next();
    await waitUntil(() => first.messages.subscriptions.length === 1);
    first.messages.subscriptions[0]?.event(inboundMessage(5, "first"));
    await next1;
    await app1.stop();

    const storedKeys = Array.from(data.keys());
    expect(storedKeys).toHaveLength(1);
    expect(storedKeys[0]).toMatch(EXPLICIT_CURSOR_KEY_PATTERN);
    // Key must not embed raw phone numbers or hostnames.
    expect(storedKeys[0]).not.toContain("+15550123");
    expect(storedKeys[0]).not.toContain("line-1.imsg.photon.codes");

    const second = makeClient("+15550123");
    second.catchUp.mockImplementation(async function* () {
      yield inboundMessage(6, "caught-up") as CatchUpEvent;
      yield { type: "catchup.complete", headSequence: 6 } as CatchUpEvent;
    });
    vi.mocked(createGrpcClient).mockReturnValueOnce(second.entry.client);

    const app2 = await Spectrum({
      telemetry: false,
      providers: [
        imessage.config({
          clients: {
            address: "line-1.imsg.photon.codes:443",
            token: "static-token",
            phone: "+15550123",
          },
          cursorStore: store,
        }),
      ],
    });
    const iter2 = app2.messages[Symbol.asyncIterator]();
    const next2 = iter2.next();
    await waitUntil(() => second.catchUp.mock.calls.length >= 1);
    const caughtUp = await next2;
    await app2.stop();

    expect(second.catchUp).toHaveBeenCalledWith(5);
    expect(caughtUp.value?.[1].id).toBe("msg-6");
    expect(data.get(storedKeys[0] ?? "")).toBe("6");
  });

  it("clears rejected cursors, notifies onCursorGap safely, and ignores corrupted stored values", async () => {
    const { data, store } = memoryStore({
      "imessage:proj:inst-gap:messages": "3",
      "imessage:proj:inst-gap:polls": "corrupted-cursor",
    });
    const gaps: IMessageCursorGap[] = [];

    const remote = makeClient("+15550999");
    setLineId(remote.entry, "inst-gap");
    remote.catchUp.mockImplementation(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new ValidationError("cursor pruned", {
            code: "invalidArgument",
            context: {},
            grpcCode: 3,
            retryable: false,
          });
        },
      }),
    }));

    const source = messages([remote.entry], PROJECT, undefined, undefined, {
      cursorStore: store,
      onCursorGap: async (gap) => {
        gaps.push(gap);
        throw new Error("gap observer error");
      },
    });

    const received: string[] = [];
    const draining = (async () => {
      for await (const msg of source) {
        received.push(msg.id);
      }
    })();

    await waitUntil(() => gaps.length === 1);
    expect(gaps[0]).toMatchObject({
      cursor: "3",
      key: "imessage:proj:inst-gap:messages",
      lineId: "inst-gap",
      phone: "+15550999",
      projectId: "proj",
      provider: "imessage",
      stream: "messages",
    });
    expect(gaps[0]?.error).toBeInstanceOf(ValidationError);

    // Corrupted poll cursor must never have triggered catchUp.
    expect(remote.catchUp).toHaveBeenCalledTimes(1);
    expect(remote.catchUp).toHaveBeenCalledWith(3);

    // After cursor rejection, the bad cursor is deleted and the stream recovers live.
    await waitUntil(() => remote.messages.subscriptions.length >= 2);
    expect(data.has("imessage:proj:inst-gap:messages")).toBe(false);

    remote.messages.subscriptions
      .at(-1)
      ?.event(inboundMessage(40, "recovered"));
    await waitUntil(() => received.includes("msg-40"));
    await source.close();
    await draining;

    expect(data.get("imessage:proj:inst-gap:messages")).toBe("40");
  });

  it("advances idle sibling streams after the skew safety window so quiet polls/groups never lag days behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { data, store } = memoryStore();
    const remote = makeClient("+15550888");
    setLineId(remote.entry, "inst-watermark");

    const source = messages([remote.entry], PROJECT, undefined, undefined, {
      cursorStore: store,
    });
    const received: string[] = [];
    const draining = (async () => {
      for await (const msg of source) {
        received.push(msg.id);
      }
    })();

    try {
      await flush();
      // Busy messages stream receives seq 5000 while polls & groups stay quiet.
      remote.messages.subscriptions[0]?.event(inboundMessage(5000, "busy"));
      await flush();
      expect(received).toEqual(["msg-5000"]);
      expect(data.get("imessage:proj:inst-watermark:messages")).toBe("5000");

      // Halfway through the safety window: quiet siblings must NOT advance yet.
      await vi.advanceTimersByTimeAsync(IDLE_WATERMARK_LAG_MS / 2);
      expect(data.get("imessage:proj:inst-watermark:polls")).toBeUndefined();
      expect(data.get("imessage:proj:inst-watermark:groups")).toBeUndefined();

      // Past the safety window while continuously live & idle: quiet siblings
      // adopt the 10s-old watermark 5000.
      await vi.advanceTimersByTimeAsync(IDLE_WATERMARK_LAG_MS / 2 + 50);
      expect(data.get("imessage:proj:inst-watermark:polls")).toBe("5000");
      expect(data.get("imessage:proj:inst-watermark:groups")).toBe("5000");
    } finally {
      vi.useRealTimers();
      await source.close();
      await draining;
    }
  });

  it("rejects zero, whitespace, hex, scientific, and unsafe integer cursors so CatchUpEvents(0) can never fire", async () => {
    const badCursors = [
      "0",
      "   ",
      "-5",
      "0x10",
      "1e3",
      "01",
      "9007199254740993",
    ];
    for (const bad of badCursors) {
      const { store } = memoryStore({
        "imessage:proj:inst-bad:messages": bad,
      });
      const remote = makeClient("+15550666");
      setLineId(remote.entry, "inst-bad");

      const source = messages([remote.entry], PROJECT, undefined, undefined, {
        cursorStore: store,
      });
      const received: string[] = [];
      const draining = (async () => {
        for await (const msg of source) {
          received.push(msg.id);
        }
      })();

      await waitUntil(() => remote.messages.subscriptions.length === 1);
      remote.messages.subscriptions[0]?.event(inboundMessage(10, "ok"));
      await waitUntil(() => received.includes("msg-10"));
      await source.close();
      await draining;

      expect(remote.catchUp).not.toHaveBeenCalled();
    }
  });

  it("handles high-volume offline catch-up + live flood (1,500 messages) with fileCursorStore without loss or duplicates", async () => {
    const dir = await makeTempDir();
    const cursorPath = join(dir, "stress-cursors.json");
    const store = fileCursorStore(cursorPath);
    await store.set("imessage:proj:shared:messages", "100");
    await store.set("imessage:proj:shared:polls", "100");

    vi.spyOn(cloud, "issueImessageTokens").mockResolvedValue({
      type: "shared",
      token: "shared-jwt",
      expiresIn: 900,
    });

    const remote = makeClient("shared");
    remote.catchUp.mockImplementation(async function* () {
      for (let seq = 101; seq <= 1100; seq += 1) {
        yield inboundMessage(seq, `offline-${seq}`) as CatchUpEvent;
      }
      yield { type: "catchup.complete", headSequence: 1100 } as CatchUpEvent;
    });
    vi.mocked(createGrpcClient).mockReturnValueOnce(remote.entry.client);

    const app = await Spectrum({
      projectId: "proj",
      projectSecret: "secret",
      telemetry: false,
      providers: [
        imessage.config({ cursorStore: fileCursorStore(cursorPath) }),
      ],
    });

    const seen: string[] = [];
    const consumer = (async () => {
      for await (const [, msg] of app.messages) {
        seen.push(msg.id);
        if (seen.length === 1000) {
          for (let seq = 1101; seq <= 1600; seq += 1) {
            remote.messages.subscriptions[0]?.event(
              inboundMessage(seq, `live-${seq}`)
            );
          }
        }
        if (seen.length === 1500) {
          break;
        }
      }
    })();

    await consumer;
    await app.stop();

    expect(remote.catchUp).toHaveBeenCalledWith(100);
    // Exact 1,500 messages in order, zero loss, zero duplicates.
    expect(seen).toHaveLength(1500);
    expect(new Set(seen).size).toBe(1500);
    expect(seen[0]).toBe("msg-101");
    expect(seen.at(-1)).toBe("msg-1600");
    // Final cursor flushed accurately to disk.
    expect(
      await fileCursorStore(cursorPath).get("imessage:proj:shared:messages")
    ).toBe("1600");
  });
});

import type {
  StatusUpdate,
  WhatsAppClient,
  WhatsAppEvent,
} from "@photon-ai/whatsapp-business";
import {
  collectUntilIdle,
  flush,
  withinMs,
} from "@spectrum-ts/test-support/timing";
import { describe, expect, it, vi } from "vitest";
import { status, type WhatsAppStatusUpdate } from "@/events";
import { notifyLineAttached, notifyLineDetached, setLineId } from "@/lines";
import { messages } from "@/messages";

const createEventQueue = <T>() => {
  const buffer: T[] = [];
  const waiters: ((result: IteratorResult<T, undefined>) => void)[] = [];
  let closed = false;

  const push = (value: T): void => {
    if (closed) {
      return;
    }
    const resolve = waiters.shift();
    if (resolve) {
      resolve({ value, done: false });
    } else {
      buffer.push(value);
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()?.({ value: undefined, done: true });
    }
  };

  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (buffer.length > 0) {
          return Promise.resolve({ value: buffer.shift() as T, done: false });
        }
        if (closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          waiters.push(resolve);
        });
      },
      return: () => {
        close();
        return Promise.resolve({ value: undefined, done: true });
      },
    }),
  };

  return { close, iterable, push };
};

interface ControllableClient {
  client: WhatsAppClient;
  closeCalls: () => number;
  emit: (event: WhatsAppEvent) => void;
  end: () => void;
  subscribe: ReturnType<typeof vi.fn>;
}

const createControllableClient = (
  phoneNumberId?: string
): ControllableClient => {
  let activeQueue = createEventQueue<WhatsAppEvent>();
  let closes = 0;

  const subscribe = vi.fn(() => {
    const queue = activeQueue;
    return {
      [Symbol.asyncIterator]: () => queue.iterable[Symbol.asyncIterator](),
      close: async () => {
        closes += 1;
        queue.close();
        activeQueue = createEventQueue<WhatsAppEvent>();
      },
    };
  });

  const client = {
    close: vi.fn(async () => undefined),
    events: { subscribe },
    media: {},
    messages: {},
  } as unknown as WhatsAppClient;

  if (phoneNumberId) {
    setLineId(client, phoneNumberId);
  }

  return {
    client,
    closeCalls: () => closes,
    emit: (event) => activeQueue.push(event),
    end: () => activeQueue.close(),
    subscribe,
  };
};

const makeStatusEvent = (
  overrides: Partial<StatusUpdate> = {},
  cursor = "cur-1"
): WhatsAppEvent => ({
  cursor,
  type: "status",
  status: {
    id: "wamid.OUT1",
    status: "failed",
    recipientId: "15551234567",
    timestamp: new Date("2026-08-01T12:00:00.000Z"),
    errors: [
      {
        code: 131_042,
        title: "Business eligibility payment issue",
        message:
          "Message failed to send because there were one or more errors related to your payment method.",
        details: "See Meta billing docs",
        href: "https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/",
      },
    ],
    bizOpaqueCallbackData: "order-42",
    conversation: {
      id: "conv-1",
      originType: "utility",
      expiration: new Date("2026-08-02T12:00:00.000Z"),
    },
    pricing: {
      billable: false,
      category: "utility",
      pricingModel: "CBP",
      type: "regular",
    },
    ...overrides,
  },
});

const makeMessageEvent = (
  id: string,
  body: string,
  cursor = "cur-m"
): WhatsAppEvent => ({
  cursor,
  type: "message",
  message: {
    id,
    from: "15559990000",
    timestamp: new Date("2026-08-01T12:00:01.000Z"),
    messageType: "text",
    errors: [],
    content: { type: "text", body },
  },
});

describe("whatsapp status event stream", () => {
  it("exposes all StatusUpdate fields plus phoneNumberId", async () => {
    const line = createControllableClient("106540352242922");
    const stream = status([line.client]);
    const iter = stream[Symbol.asyncIterator]();

    const pending = iter.next();
    line.emit(makeStatusEvent());

    const result = await pending;
    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: "wamid.OUT1",
      status: "failed",
      recipientId: "15551234567",
      timestamp: new Date("2026-08-01T12:00:00.000Z"),
      errors: [
        {
          code: 131_042,
          title: "Business eligibility payment issue",
          message:
            "Message failed to send because there were one or more errors related to your payment method.",
          details: "See Meta billing docs",
          href: "https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/",
        },
      ],
      bizOpaqueCallbackData: "order-42",
      conversation: {
        id: "conv-1",
        originType: "utility",
        expiration: new Date("2026-08-02T12:00:00.000Z"),
      },
      pricing: {
        billable: false,
        category: "utility",
        pricingModel: "CBP",
        type: "regular",
      },
      phoneNumberId: "106540352242922",
    } satisfies WhatsAppStatusUpdate);

    await stream.close();
    expect(line.closeCalls()).toBe(1);
  });

  it("shares a single gRPC subscription per line across messages and status", async () => {
    const line = createControllableClient("phone-shared");
    const msgStream = messages([line.client]);
    const statusStream = status([line.client]);

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();

    const firstMsg = msgIter.next();
    const firstStatus = statusIter.next();

    // Only one underlying subscribe() call for both streams.
    expect(line.subscribe).toHaveBeenCalledTimes(1);

    line.emit(makeStatusEvent({ id: "wamid.S1", status: "sent", errors: [] }));
    line.emit(makeMessageEvent("wamid.M1", "hello"));

    expect((await firstStatus).value).toMatchObject({
      id: "wamid.S1",
      status: "sent",
      phoneNumberId: "phone-shared",
    });
    expect((await firstMsg).value).toMatchObject({
      id: "wamid.M1",
      content: { type: "text", text: "hello" },
    });

    // Closing status keeps the shared subscription open for messages.
    await statusStream.close();
    expect(line.closeCalls()).toBe(0);

    const secondMsg = msgIter.next();
    line.emit(
      makeStatusEvent({ id: "wamid.S2", status: "delivered", errors: [] })
    );
    line.emit(makeMessageEvent("wamid.M2", "still alive"));
    expect((await secondMsg).value).toMatchObject({
      id: "wamid.M2",
      content: { type: "text", text: "still alive" },
    });

    // Closing the last consumer tears down the shared subscription.
    await msgStream.close();
    expect(line.closeCalls()).toBe(1);
  });

  it("drops status events cleanly when only messages is consumed", async () => {
    const line = createControllableClient("phone-msg-only");
    const msgStream = messages([line.client]);
    const msgIter = msgStream[Symbol.asyncIterator]();

    const nextMsg = msgIter.next();
    for (let i = 0; i < 500; i += 1) {
      line.emit(
        makeStatusEvent({ id: `wamid.BURST.${i}`, status: "sent", errors: [] })
      );
    }
    line.emit(makeMessageEvent("wamid.AFTER", "unblocked"));

    const received = await nextMsg;
    expect(received.done).toBe(false);
    expect(received.value).toMatchObject({
      id: "wamid.AFTER",
      content: { type: "text", text: "unblocked" },
    });
    expect(line.subscribe).toHaveBeenCalledTimes(1);

    await msgStream.close();
  });

  it("evicts oldest buffered status updates without blocking messages when status consumer stalls", async () => {
    const line = createControllableClient("phone-bounded");
    const msgStream = messages([line.client]);
    const statusStream = status([line.client], { bufferLimit: 3 });

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();

    // Prime both consumers and read the first status so the status consumer
    // is now paused while the shared pump continues running.
    const initialStatus = statusIter.next();
    line.emit(makeStatusEvent({ id: "wamid.S0", status: "sent", errors: [] }));
    expect((await initialStatus).value).toMatchObject({ id: "wamid.S0" });

    // Flood 20 status updates without reading statusIter, followed by a message.
    const nextMsg = msgIter.next();
    for (let i = 1; i <= 20; i += 1) {
      line.emit(
        makeStatusEvent({ id: `wamid.S${i}`, status: "delivered", errors: [] })
      );
    }
    line.emit(makeMessageEvent("wamid.M_FAST", "not blocked"));

    // Messages must arrive promptly despite the stalled status consumer.
    expect(await withinMs(nextMsg, 1000)).toBe("resolved");
    expect((await nextMsg).value).toMatchObject({ id: "wamid.M_FAST" });

    // Drain whatever remains buffered in statusStream after natural EOF.
    line.end();
    const remaining: WhatsAppStatusUpdate[] = [];
    for (let i = 0; i < 10; i += 1) {
      const winner = await Promise.race([
        statusIter.next().then((r) => ({ kind: "item" as const, r })),
        new Promise<{ kind: "idle" }>((resolve) =>
          setTimeout(() => resolve({ kind: "idle" }), 30)
        ),
      ]);
      if (winner.kind === "idle" || winner.r.done) {
        break;
      }
      remaining.push(winner.r.value);
    }

    // Strictly bounded: far fewer than 20, and retains the newest update.
    expect(remaining.length).toBeLessThanOrEqual(5);
    expect(remaining.at(-1)?.id).toBe("wamid.S20");

    await msgStream.close();
    await statusStream.close();
  });

  it("tracks dynamically attached and detached cloud lines with per-line phoneNumberId", async () => {
    const lineA = createControllableClient("phone-A");
    const lineB = createControllableClient("phone-B");
    const clients: WhatsAppClient[] = [lineA.client];

    const statusStream = status(clients);
    const iter = statusStream[Symbol.asyncIterator]();

    const first = iter.next();
    lineA.emit(makeStatusEvent({ id: "wamid.A1", status: "sent", errors: [] }));
    expect((await first).value).toMatchObject({
      id: "wamid.A1",
      phoneNumberId: "phone-A",
    });

    // Attach line B dynamically (as cloud token reconciliation does).
    clients.push(lineB.client);
    notifyLineAttached(clients, lineB.client);

    const second = iter.next();
    lineB.emit(makeStatusEvent({ id: "wamid.B1", status: "failed" }));
    expect((await second).value).toMatchObject({
      id: "wamid.B1",
      phoneNumberId: "phone-B",
      status: "failed",
    });

    // Detach line A and verify its subscription closes while line B continues.
    clients.splice(0, 1);
    await Promise.all(notifyLineDetached(clients, lineA.client));
    expect(lineA.closeCalls()).toBe(1);

    const third = iter.next();
    lineB.emit(makeStatusEvent({ id: "wamid.B2", status: "read", errors: [] }));
    expect((await third).value).toMatchObject({
      id: "wamid.B2",
      phoneNumberId: "phone-B",
      status: "read",
    });

    await statusStream.close();
    expect(lineB.closeCalls()).toBe(1);
  });

  it("drains buffered status events before ending on natural EOF", async () => {
    const client = {
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield makeStatusEvent({
              id: "wamid.EOF1",
              status: "sent",
              errors: [],
            });
            yield makeStatusEvent({ id: "wamid.EOF2", status: "failed" });
          },
          close: async () => undefined,
        }),
      },
    } as unknown as WhatsAppClient;
    setLineId(client, "phone-eof");

    const received = await collectUntilIdle(status([client]));
    expect(received.map((s) => [s.id, s.status, s.phoneNumberId])).toEqual([
      ["wamid.EOF1", "sent", "phone-eof"],
      ["wamid.EOF2", "failed", "phone-eof"],
    ]);
  });

  it("keeps status alive when messages closes first and closes underlying stream once status closes", async () => {
    const line = createControllableClient("phone-reverse-close");
    const msgStream = messages([line.client]);
    const statusStream = status([line.client]);

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();

    const firstMsg = msgIter.next();
    const firstStatus = statusIter.next();
    expect(line.subscribe).toHaveBeenCalledTimes(1);

    line.emit(makeMessageEvent("wamid.REV_M1", "first"));
    line.emit(
      makeStatusEvent({ id: "wamid.REV_S1", status: "sent", errors: [] })
    );
    expect((await firstMsg).value).toMatchObject({ id: "wamid.REV_M1" });
    expect((await firstStatus).value).toMatchObject({ id: "wamid.REV_S1" });

    // Close messages first: shared subscription must stay open for status.
    await msgStream.close();
    expect(line.closeCalls()).toBe(0);

    const secondStatus = statusIter.next();
    line.emit(makeMessageEvent("wamid.REV_M2", "ignored"));
    line.emit(makeStatusEvent({ id: "wamid.REV_S2", status: "failed" }));
    expect((await secondStatus).value).toMatchObject({
      id: "wamid.REV_S2",
      status: "failed",
      phoneNumberId: "phone-reverse-close",
    });

    await statusStream.close();
    expect(line.closeCalls()).toBe(1);
  });

  it("closes underlying eventStream on synchronous error / EOF and revives both streams on re-attach", async () => {
    let attempt = 0;
    const closeSpy = vi.fn(async () => undefined);
    let liveQueue = createEventQueue<WhatsAppEvent>();

    const subscribe = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        // Synchronous throw on first iterator.next() must NOT wedge activeRun
        // and must still invoke eventStream.close().
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              throw new Error("sync iterator failure");
            },
          }),
          close: closeSpy,
        };
      }
      const queue = liveQueue;
      return {
        [Symbol.asyncIterator]: () => queue.iterable[Symbol.asyncIterator](),
        close: async () => {
          await closeSpy();
          queue.close();
          liveQueue = createEventQueue<WhatsAppEvent>();
        },
      };
    });

    const client = {
      close: vi.fn(async () => undefined),
      events: { subscribe },
      media: {},
      messages: {},
    } as unknown as WhatsAppClient;
    setLineId(client, "phone-revive");

    const clients: WhatsAppClient[] = [client];
    const msgStream = messages(clients);
    const statusStream = status(clients);

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();
    const pendingMsg = msgIter.next();
    const pendingStatus = statusIter.next();

    // Wait for the failed first run to close its stream and for both stream
    // groups to finish dropping the faulted member.
    await vi.waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    await flush();

    // Cloud token refresh re-asserts `attach(client)`: both groups must revive
    // onto ONE fresh shared subscription.
    notifyLineAttached(clients, client);
    expect(subscribe).toHaveBeenCalledTimes(2);

    liveQueue.push(makeMessageEvent("wamid.REVIVED_M", "back online"));
    liveQueue.push(
      makeStatusEvent({
        id: "wamid.REVIVED_S",
        status: "delivered",
        errors: [],
      })
    );

    expect((await pendingMsg).value).toMatchObject({ id: "wamid.REVIVED_M" });
    expect((await pendingStatus).value).toMatchObject({
      id: "wamid.REVIVED_S",
      phoneNumberId: "phone-revive",
    });

    await msgStream.close();
    await statusStream.close();
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("clamps oversized bufferLimit values cleanly without throwing RangeError", async () => {
    const line = createControllableClient("phone-clamp");
    const stream = status([line.client], { bufferLimit: 2 ** 32 });
    const iter = stream[Symbol.asyncIterator]();

    const pending = iter.next();
    line.emit(
      makeStatusEvent({ id: "wamid.CLAMP1", status: "sent", errors: [] })
    );
    expect((await pending).value).toMatchObject({
      id: "wamid.CLAMP1",
      phoneNumberId: "phone-clamp",
    });

    await stream.close();
  });
});

describe("whatsappBusiness Spectrum integration — events.status", () => {
  it("binds direct-mode phoneNumberId, stays lazy until read, exposes wa.status & app.status, and tears down on stop()", async () => {
    vi.resetModules();

    const line = createControllableClient();
    const createClientMock = vi.fn(() => line.client);

    vi.doMock("@photon-ai/whatsapp-business", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("@photon-ai/whatsapp-business")>();
      return {
        ...actual,
        createClient: createClientMock,
      };
    });

    const { Spectrum } = await import("@spectrum-ts/core");
    const { whatsappBusiness } = await import("@/index");

    const app = await Spectrum({
      providers: [
        whatsappBusiness.config({
          accessToken: "EAAG-test-token",
          phoneNumberId: "998877665544",
        }),
      ],
    });

    const wa = whatsappBusiness(app);

    // Lazy: neither Spectrum() nor whatsappBusiness(app) opens a subscription.
    expect(line.subscribe).not.toHaveBeenCalled();

    const waIter = wa.status[Symbol.asyncIterator]();
    const appIter = app.status[Symbol.asyncIterator]();
    const msgIter = app.messages[Symbol.asyncIterator]();

    const waNext = waIter.next();
    const appNext = appIter.next();
    const msgNext = msgIter.next();

    // Still only ONE shared gRPC subscription across messages + wa.status + app.status!
    expect(line.subscribe).toHaveBeenCalledTimes(1);

    line.emit(
      makeStatusEvent({
        id: "wamid.DIRECT1",
        status: "failed",
      })
    );
    line.emit(makeMessageEvent("wamid.IN1", "ping"));

    const waResult = await waNext;
    const appResult = await appNext;
    const msgResult = await msgNext;

    expect(waResult.done).toBe(false);
    expect(appResult.done).toBe(false);
    expect(msgResult.done).toBe(false);
    if (waResult.done || appResult.done || msgResult.done) {
      throw new Error("expected live events");
    }

    const waEvent: WhatsAppStatusUpdate = waResult.value;
    const appEvent: WhatsAppStatusUpdate & { platform: "whatsapp_business" } =
      appResult.value;
    const [, inboundMsg] = msgResult.value;

    expect(waEvent.id).toBe("wamid.DIRECT1");
    expect(waEvent.phoneNumberId).toBe("998877665544");
    expect(waEvent.errors[0]?.code).toBe(131_042);
    expect("platform" in waEvent).toBe(false);

    expect(appEvent.id).toBe("wamid.DIRECT1");
    expect(appEvent.phoneNumberId).toBe("998877665544");
    expect(appEvent.platform).toBe("whatsapp_business");

    expect(inboundMsg.id).toBe("wamid.IN1");

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    expect(line.closeCalls()).toBe(1);
    expect((await waIter.next()).done).toBe(true);

    vi.doUnmock("@photon-ai/whatsapp-business");
  });

  it("bounds memory end-to-end through Spectrum() when wa.status stalls while app.messages keeps flowing", async () => {
    vi.resetModules();

    const line = createControllableClient();
    const createClientMock = vi.fn(() => line.client);

    vi.doMock("@photon-ai/whatsapp-business", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("@photon-ai/whatsapp-business")>();
      return {
        ...actual,
        createClient: createClientMock,
      };
    });

    const { Spectrum } = await import("@spectrum-ts/core");
    const { whatsappBusiness } = await import("@/index");

    const app = await Spectrum({
      providers: [
        whatsappBusiness.config({
          accessToken: "EAAG-test-token",
          phoneNumberId: "112233445566",
        }),
      ],
    });

    const wa = whatsappBusiness(app);
    const waStatusIter = wa.status[Symbol.asyncIterator]();
    const msgIter = app.messages[Symbol.asyncIterator]();

    // Prime both streams so wa.status is subscribed then intentionally stalled.
    const status0 = waStatusIter.next();
    line.emit(
      makeStatusEvent({ id: "wamid.E2E.0", status: "sent", errors: [] })
    );
    expect((await status0).value).toMatchObject({ id: "wamid.E2E.0" });

    // Flood 2500 status updates (exceeding both the per-line and broadcast
    // 1024-item caps combined) while wa.status is never read, then emit an
    // inbound message.
    const nextMsg = msgIter.next();
    for (let i = 1; i <= 2500; i += 1) {
      line.emit(
        makeStatusEvent({
          id: `wamid.E2E.${i}`,
          status: "delivered",
          errors: [],
        })
      );
    }
    line.emit(makeMessageEvent("wamid.E2E.MSG", "unblocked through Spectrum"));

    expect(await withinMs(nextMsg, 1500)).toBe("resolved");
    const msgResult = await nextMsg;
    expect(msgResult.done).toBe(false);
    if (!msgResult.done) {
      expect(msgResult.value[1].id).toBe("wamid.E2E.MSG");
    }

    // Let the broadcast pump finish draining into the bounded subscriber ring.
    await flush();

    // Resume wa.status: oldest updates beyond the bounded cap must have been
    // evicted rather than accumulating unboundedly in broadcast().
    const firstRetained = await waStatusIter.next();
    expect(firstRetained.done).toBe(false);
    if (!firstRetained.done) {
      const retainedIndex = Number(firstRetained.value.id.split(".").at(-1));
      expect(retainedIndex).toBeGreaterThanOrEqual(400);
    }

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    vi.doUnmock("@photon-ai/whatsapp-business");
  });
});

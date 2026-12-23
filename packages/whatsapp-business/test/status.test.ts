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
import z from "zod";
import {
  messageStatus,
  type WhatsAppMessageStatus,
  type WhatsAppStatusUpdate,
} from "@/events";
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
    recipientUserId: "US.13491208655302741918",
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

describe("whatsapp messageStatus event stream", () => {
  it("exposes contracted WhatsAppStatusUpdate fields plus phoneNumberId without leaking uncontracted upstream fields", async () => {
    const line = createControllableClient("106540352242922");
    const stream = messageStatus([line.client]);
    const iter = stream[Symbol.asyncIterator]();

    const pending = iter.next();
    line.emit(makeStatusEvent());

    const result = await pending;
    expect(result.done).toBe(false);
    if (result.done) {
      throw new Error("expected status update");
    }
    const update: WhatsAppStatusUpdate = result.value;
    const statusValue: WhatsAppMessageStatus = update.status;
    expect(statusValue).toBe("failed");

    expect(update).toEqual({
      id: "wamid.OUT1",
      status: "failed",
      recipientId: "15551234567",
      phoneNumberId: "106540352242922",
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
    } satisfies WhatsAppStatusUpdate);

    // Explicitly verify runtime object does not leak uncontracted upstream keys.
    expect("bizOpaqueCallbackData" in update).toBe(false);
    expect("recipientUserId" in update).toBe(false);

    await stream.close();
    expect(line.closeCalls()).toBe(1);
  });

  it("shares a single gRPC subscription per line across messages and messageStatus", async () => {
    const line = createControllableClient("phone-shared");
    const msgStream = messages([line.client]);
    const statusStream = messageStatus([line.client]);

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

  it("tracks dynamically attached and detached cloud lines with per-line phoneNumberId", async () => {
    const lineA = createControllableClient("phone-A");
    const lineB = createControllableClient("phone-B");
    const clients: WhatsAppClient[] = [lineA.client];

    const statusStream = messageStatus(clients);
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

    const received = await collectUntilIdle(messageStatus([client]));
    expect(received.map((s) => [s.id, s.status, s.phoneNumberId])).toEqual([
      ["wamid.EOF1", "sent", "phone-eof"],
      ["wamid.EOF2", "failed", "phone-eof"],
    ]);
  });

  it("keeps messageStatus alive when messages closes first and closes underlying stream once messageStatus closes", async () => {
    const line = createControllableClient("phone-reverse-close");
    const msgStream = messages([line.client]);
    const statusStream = messageStatus([line.client]);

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

  it("isolates a malformed status payload without disrupting messages or subsequent status updates", async () => {
    const line = createControllableClient("phone-poison");
    const msgStream = messages([line.client]);
    const statusStream = messageStatus([line.client]);

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();

    const pendingMsg = msgIter.next();
    const pendingStatus = statusIter.next();

    // Malformed status missing `errors` array would throw inside `toWhatsAppStatusUpdate`.
    line.emit({
      cursor: "cur-poison",
      type: "status",
      status: {
        id: "wamid.POISON_STATUS",
        status: "failed",
        recipientId: "15550009999",
        timestamp: new Date("2026-08-01T12:00:00.000Z"),
        errors: undefined,
      } as unknown as StatusUpdate,
    });
    line.emit(makeMessageEvent("wamid.AFTER_POISON_M", "still alive"));
    line.emit(
      makeStatusEvent({
        id: "wamid.AFTER_POISON_S",
        status: "delivered",
        errors: [],
      })
    );

    expect((await pendingMsg).value).toMatchObject({
      id: "wamid.AFTER_POISON_M",
    });
    expect((await pendingStatus).value).toMatchObject({
      id: "wamid.AFTER_POISON_S",
      status: "delivered",
      phoneNumberId: "phone-poison",
    });

    await msgStream.close();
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
    const statusStream = messageStatus(clients);

    const msgIter = msgStream[Symbol.asyncIterator]();
    const statusIter = statusStream[Symbol.asyncIterator]();
    const pendingMsg = msgIter.next();
    const pendingStatus = statusIter.next();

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

  it("does not kill a new listener attached while a dying LineEventHub run is awaiting closeUnderlying()", async () => {
    let attempt = 0;
    const closeGate = Promise.withResolvers<void>();
    const secondQueue = createEventQueue<WhatsAppEvent>();
    let firstCloseEntered = false;

    const subscribe = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return {
          async *[Symbol.asyncIterator]() {
            // Natural EOF right away -> enters `finally` and awaits closeGate.
          },
          close: async () => {
            firstCloseEntered = true;
            await closeGate.promise;
          },
        };
      }
      return {
        [Symbol.asyncIterator]: () =>
          secondQueue.iterable[Symbol.asyncIterator](),
        close: async () => {
          secondQueue.close();
        },
      };
    });

    const client = {
      close: vi.fn(async () => undefined),
      events: { subscribe },
      media: {},
      messages: {},
    } as unknown as WhatsAppClient;
    setLineId(client, "phone-teardown-race");

    // Start first listener; its run ends immediately and pauses inside close().
    const firstStream = messageStatus([client]);
    const firstIter = firstStream[Symbol.asyncIterator]();
    const firstNext = firstIter.next();

    await vi.waitFor(() => {
      expect(firstCloseEntered).toBe(true);
    });

    // Attach a brand-new listener WHILE run 1 is still awaiting closeUnderlying().
    const secondStream = messageStatus([client]);
    const secondIter = secondStream[Symbol.asyncIterator]();
    const secondNext = secondIter.next();
    expect(subscribe).toHaveBeenCalledTimes(2);

    // Now finish run 1's closeUnderlying(). Run 1 must NOT end secondStream!
    closeGate.resolve();
    await flush();

    secondQueue.push(
      makeStatusEvent({ id: "wamid.NEW_RUN", status: "failed" })
    );
    expect((await secondNext).value).toMatchObject({
      id: "wamid.NEW_RUN",
      status: "failed",
      phoneNumberId: "phone-teardown-race",
    });

    await firstStream.close();
    await secondStream.close();
    await firstNext;
  });
});

describe("whatsappBusiness Spectrum integration — events.messageStatus", () => {
  it("stays lazy, supports multi-subscriber & break+reiterate with 0<->1 gRPC teardown, and works across multi-provider app.messageStatus", async () => {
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

    const { definePlatform, Spectrum, stream } = await import(
      "@spectrum-ts/core"
    );
    const { whatsappBusiness } = await import("@/index");

    // Second provider in the same Spectrum instance to verify multi-provider typing & fan-in.
    const otherPlatform = definePlatform("other_platform", {
      config: z.object({}),
      lifecycle: { createClient: () => Promise.resolve({}) },
      user: { resolve: async ({ input }) => ({ id: input.userID }) },
      space: {
        create: async ({ input }) => ({ id: input.users[0]?.id ?? "space-1" }),
      },
      messages: () => stream<never>(() => undefined),
      send: () => Promise.resolve(undefined),
    });

    const app = await Spectrum({
      providers: [
        whatsappBusiness.config({
          accessToken: "EAAG-test-token",
          phoneNumberId: "998877665544",
        }),
        otherPlatform.config({}),
      ],
    });

    const wa = whatsappBusiness(app);

    // Lazy: narrowing & reading property does NOT open a gRPC subscription.
    expect(wa.messageStatus).toBe(wa.messageStatus);
    expect(app.messageStatus).toBe(app.messageStatus);
    expect(line.subscribe).not.toHaveBeenCalled();

    // Two concurrent wa.messageStatus consumers + one app.messageStatus consumer.
    const waIter1 = wa.messageStatus[Symbol.asyncIterator]();
    const waIter2 = wa.messageStatus[Symbol.asyncIterator]();
    const appIter = app.messageStatus[Symbol.asyncIterator]();

    const waNext1 = waIter1.next();
    const waNext2 = waIter2.next();
    const appNext = appIter.next();

    // All three share ONE gRPC subscription.
    expect(line.subscribe).toHaveBeenCalledTimes(1);

    line.emit(makeStatusEvent({ id: "wamid.DIRECT1", status: "failed" }));

    const r1 = await waNext1;
    const r2 = await waNext2;
    const rApp = await appNext;
    if (r1.done || r2.done || rApp.done) {
      throw new Error("expected status events");
    }

    const waEvent: WhatsAppStatusUpdate = r1.value;
    const appEvent: WhatsAppStatusUpdate & {
      readonly platform: "whatsapp_business";
    } = rApp.value;

    expect(waEvent.id).toBe("wamid.DIRECT1");
    expect(waEvent.phoneNumberId).toBe("998877665544");
    expect(waEvent.errors[0]?.code).toBe(131_042);
    expect("platform" in waEvent).toBe(false);
    expect("bizOpaqueCallbackData" in waEvent).toBe(false);
    expect(r2.value).toEqual(waEvent);

    expect(appEvent.id).toBe("wamid.DIRECT1");
    expect(appEvent.phoneNumberId).toBe("998877665544");
    expect(appEvent.platform).toBe("whatsapp_business");

    // One consumer breaking keeps the other consumers and the gRPC stream alive.
    await waIter1.return?.();
    expect(line.closeCalls()).toBe(0);

    const wa2Next = waIter2.next();
    line.emit(
      makeStatusEvent({ id: "wamid.DIRECT2", status: "delivered", errors: [] })
    );
    expect((await wa2Next).value).toMatchObject({ id: "wamid.DIRECT2" });

    // Breaking out of ALL remaining consumers tears down the gRPC stream immediately (1 -> 0).
    await waIter2.return?.();
    await appIter.return?.();
    expect(line.closeCalls()).toBe(1);

    // Re-iterating after `break` opens a fresh gRPC subscription (0 -> 1) and delivers.
    const waIterAgain = wa.messageStatus[Symbol.asyncIterator]();
    const msgIter = app.messages[Symbol.asyncIterator]();
    const againNext = waIterAgain.next();
    const msgNext = msgIter.next();
    expect(line.subscribe).toHaveBeenCalledTimes(2);

    line.emit(makeStatusEvent({ id: "wamid.DIRECT3", status: "failed" }));
    line.emit(makeMessageEvent("wamid.IN1", "ping"));
    expect((await againNext).value).toMatchObject({ id: "wamid.DIRECT3" });
    expect((await msgNext).value?.[1].id).toBe("wamid.IN1");

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    expect(line.closeCalls()).toBe(2);
    expect((await waIterAgain.next()).done).toBe(true);

    vi.doUnmock("@photon-ai/whatsapp-business");
  });

  it("preserves async failed errors ahead of high-volume sent/delivered receipts when wa.messageStatus stalls", async () => {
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
    const waStatusIter = wa.messageStatus[Symbol.asyncIterator]();
    const msgIter = app.messages[Symbol.asyncIterator]();

    // Prime both streams so wa.messageStatus is subscribed then intentionally stalled.
    const status0 = waStatusIter.next();
    line.emit(
      makeStatusEvent({ id: "wamid.E2E.0", status: "sent", errors: [] })
    );
    expect((await status0).value).toMatchObject({ id: "wamid.E2E.0" });

    // Emit an early 131042 failure, then flood 2500 ordinary `delivered` updates
    // (> 1024 buffer limit) while wa.messageStatus is stalled, followed by an
    // inbound message.
    const nextMsg = msgIter.next();
    line.emit(makeStatusEvent({ id: "wamid.FAIL.131042", status: "failed" }));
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

    // Inbound messages remain completely unblocked.
    expect(await withinMs(nextMsg, 1500)).toBe("resolved");
    const msgResult = await nextMsg;
    expect(msgResult.done).toBe(false);
    if (!msgResult.done) {
      expect(msgResult.value[1].id).toBe("wamid.E2E.MSG");
    }

    // Let the broadcast pump finish draining into the single 1024-slot buffer.
    await flush();

    // First retained item MUST be the preserved 131042 failure, followed by
    // the newest 1023 ordinary delivered receipts (exact single-layer 1024 cap).
    const firstRetained = await waStatusIter.next();
    expect(firstRetained.done).toBe(false);
    if (!firstRetained.done) {
      expect(firstRetained.value.id).toBe("wamid.FAIL.131042");
      expect(firstRetained.value.status).toBe("failed");
      expect(firstRetained.value.errors[0]?.code).toBe(131_042);
    }

    const secondRetained = await waStatusIter.next();
    expect(secondRetained.done).toBe(false);
    if (!secondRetained.done) {
      expect(secondRetained.value.id).toBe("wamid.E2E.1478");
    }

    expect(await withinMs(app.stop(), 1500)).toBe("resolved");
    vi.doUnmock("@photon-ai/whatsapp-business");
  });
});

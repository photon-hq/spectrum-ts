import {
  type AdvancedIMessage,
  createGrpcClient,
  type MessageEvent,
  type Message as SDKMessage,
} from "@photon-ai/advanced-imessage/grpc";
import { type Message, Spectrum } from "@spectrum-ts/core";
import { stubCloud } from "@spectrum-ts/test-support/cloud";
import { makeQueue } from "@spectrum-ts/test-support/platform";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { imessage } from "@/index";
import { getRemoteAttachment } from "@/remote/attachments";

vi.mock("@photon-ai/advanced-imessage/grpc", async (original) => ({
  ...(await original<typeof import("@photon-ai/advanced-imessage/grpc")>()),
  createGrpcClient: vi.fn(),
}));

const loggedWarnings = vi.hoisted(() => ({
  message: vi.fn(),
  stream: vi.fn(),
}));

vi.mock("@photon-ai/otel", async (original) => {
  const actual = await original<typeof import("@photon-ai/otel")>();
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args);
      if (args[0] === "spectrum.imessage.stream") {
        return { ...logger, warn: loggedWarnings.stream };
      }
      if (args[0] === "spectrum.message") {
        return { ...logger, warn: loggedWarnings.message };
      }
      return logger;
    },
  };
});

stubCloud();

afterEach(() => {
  loggedWarnings.stream.mockClear();
  loggedWarnings.message.mockClear();
  vi.unstubAllEnvs();
});

const CREATED_AT = new Date("2026-12-07T02:23:16.000Z");
const CHAT_GUID = "iMessage;-;+15551230001";
const LINE_PHONE = "+14155559315";

const idleEventStream = () => {
  const queue = makeQueue<never>();
  return Object.assign(queue.iter, {
    close: async () => {
      queue.close();
    },
  });
};

const eventStream = (events: MessageEvent[]) => {
  const queue = makeQueue<MessageEvent>();
  for (const event of events) {
    queue.push(event);
  }
  return Object.assign(queue.iter, {
    close: async () => {
      queue.close();
    },
  });
};

const attachmentInfo = (
  guid: string,
  totalBytes: number,
  overrides: Partial<SDKMessage["content"]["attachments"][number]> = {}
): SDKMessage["content"]["attachments"][number] => ({
  fileName: "photo.jpg",
  guid,
  isHidden: false,
  isOutgoing: false,
  isSticker: false,
  mimeType: "image/jpeg",
  totalBytes,
  transferState: "finished",
  uti: "public.jpeg",
  ...overrides,
});

const inboundAttachmentEvent = (
  sequence: number,
  guid: string,
  attachment: SDKMessage["content"]["attachments"][number],
  messageOverrides: Partial<SDKMessage> = {}
): MessageEvent =>
  ({
    chatGuid: CHAT_GUID,
    isFromMe: false,
    message: {
      appliedReactions: [],
      chatGuids: [CHAT_GUID],
      content: {
        attachments: [attachment],
        formatting: [],
        mentions: [],
      },
      dataDetectorResultsPresent: false,
      dateCreated: CREATED_AT,
      didNotifyRecipient: true,
      guid,
      isArchived: false,
      isAudioMessage: false,
      isAutoReply: false,
      isCorrupt: false,
      isDelayed: false,
      isDelivered: true,
      isDeliveredQuietly: false,
      isExpirable: false,
      isForward: false,
      isFromMe: false,
      isSent: true,
      isServiceMessage: false,
      isSpam: false,
      isSystemMessage: false,
      itemType: "normal",
      placedStickers: [],
      sendErrorCode: 0,
      sender: {
        address: "+15551230001",
        country: "US",
        service: "iMessage",
      },
      ...messageOverrides,
    },
    occurredAt: CREATED_AT,
    sequence,
    type: "message.received",
  }) as MessageEvent;

describe("iMessage negative attachment size", () => {
  it("delivers inbound attachments and voice messages with negative totalBytes through Spectrum without warnings", async () => {
    const events: MessageEvent[] = [
      inboundAttachmentEvent(1, "msg-neg-att", attachmentInfo("att-neg", -1)),
      inboundAttachmentEvent(
        2,
        "msg-neg-voice",
        attachmentInfo("att-voice-neg", -1, {
          fileName: "Audio Message.caf",
          mimeType: "application/octet-stream",
          uti: "com.apple.coreaudio-format",
        }),
        { isAudioMessage: true }
      ),
      inboundAttachmentEvent(3, "msg-zero-att", attachmentInfo("att-zero", 0)),
      inboundAttachmentEvent(4, "msg-pos-att", attachmentInfo("att-pos", 1024)),
    ];

    const remote = {
      close: vi.fn(async () => undefined),
      groups: { subscribeEvents: idleEventStream },
      messages: { subscribeEvents: () => eventStream(events) },
      polls: { subscribeEvents: idleEventStream },
    } as unknown as AdvancedIMessage;
    vi.mocked(createGrpcClient).mockReturnValue(remote);
    vi.stubEnv("SPECTRUM_PROJECT_ID", undefined);
    vi.stubEnv("SPECTRUM_PROJECT_SECRET", undefined);

    const app = await Spectrum({
      providers: [
        imessage.config({
          clients: {
            address: "unused.test:443",
            phone: LINE_PHONE,
            token: "test-token",
          },
        }),
      ],
      telemetry: false,
    });
    onTestFinished(() => app.stop());

    const iterator = app.messages[Symbol.asyncIterator]();
    const received: Message[] = [];
    while (received.length < events.length) {
      const next = await iterator.next();
      expect(next.done).toBe(false);
      if (next.done) {
        throw new Error("expected message");
      }
      received.push(next.value[1]);
    }

    expect(received.map((m) => m.id)).toEqual([
      "msg-neg-att",
      "msg-neg-voice",
      "msg-zero-att",
      "msg-pos-att",
    ]);

    const [negAtt, negVoice, zeroAtt, posAtt] = received;
    expect(negAtt?.content).toMatchObject({
      id: "att-neg",
      mimeType: "image/jpeg",
      name: "photo.jpg",
      size: undefined,
      type: "attachment",
    });
    expect(
      negAtt && imessage.is(negAtt)
        ? negAtt.attachmentMetadata?.[0]?.totalBytes
        : undefined
    ).toBe(-1);

    expect(negVoice?.content).toMatchObject({
      id: "att-voice-neg",
      mimeType: "audio/x-caf",
      name: "Audio Message.caf",
      size: undefined,
      type: "voice",
    });
    expect(
      negVoice && imessage.is(negVoice)
        ? negVoice.attachmentMetadata?.[0]?.totalBytes
        : undefined
    ).toBe(-1);

    expect(zeroAtt?.content).toMatchObject({
      id: "att-zero",
      size: 0,
      type: "attachment",
    });
    expect(posAtt?.content).toMatchObject({
      id: "att-pos",
      size: 1024,
      type: "attachment",
    });

    expect(loggedWarnings.stream).not.toHaveBeenCalled();
    expect(loggedWarnings.message).not.toHaveBeenCalled();
  });

  it("omits size in getRemoteAttachment when totalBytes is negative", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(attachmentInfo("att-neg", -1))
      .mockResolvedValueOnce(attachmentInfo("att-zero", 0))
      .mockResolvedValueOnce(attachmentInfo("att-pos", 256));
    const remote = {
      attachments: { get },
    } as unknown as AdvancedIMessage;

    const negative = await getRemoteAttachment(remote, "att-neg");
    const zero = await getRemoteAttachment(remote, "att-zero");
    const positive = await getRemoteAttachment(remote, "att-pos");

    expect(negative).toMatchObject({
      id: "att-neg",
      mimeType: "image/jpeg",
      name: "photo.jpg",
      size: undefined,
      type: "attachment",
    });
    expect(zero?.size).toBe(0);
    expect(positive?.size).toBe(256);
  });
});

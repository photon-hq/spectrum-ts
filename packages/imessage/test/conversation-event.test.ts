import type {
  AdvancedIMessage,
  MessageEvent,
  Message as SDKMessage,
} from "@photon-ai/advanced-imessage/grpc";
import { describe, expect, it } from "vitest";
import { MessageCache } from "@/cache";
import { isConversationEvent } from "@/conversation-event";
import { type ReceivedEvent, toInboundMessages } from "@/remote/inbound";

const CREATED_AT = new Date("2026-02-03T04:05:06.000Z");

const nativeMessage = (overrides: Partial<SDKMessage> = {}): SDKMessage => ({
  appliedReactions: [],
  chatGuids: ["iMessage;+;chat-guid"],
  content: { attachments: [], formatting: [], mentions: [], text: undefined },
  dataDetectorResultsPresent: false,
  dateCreated: CREATED_AT,
  didNotifyRecipient: true,
  guid: "message-guid",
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
  sender: { address: "+15551230001", country: "US", service: "iMessage" },
  ...overrides,
});

const receivedEvent = (message: SDKMessage): ReceivedEvent =>
  ({
    chatGuid: "iMessage;+;chat-guid",
    isFromMe: message.isFromMe,
    message,
    occurredAt: CREATED_AT,
    sequence: 1,
    type: "message.received",
  }) as Extract<MessageEvent, { type: "message.received" }>;

const inbound = async (message: SDKMessage) => {
  const [first] = await toInboundMessages(
    { messages: {} } as unknown as AdvancedIMessage,
    new MessageCache(),
    receivedEvent(message),
    "+15550000000"
  );
  if (!first) {
    throw new Error("expected an inbound message");
  }
  return first;
};

describe("isConversationEvent", () => {
  it.each([
    "chatAction",
    "groupNameChange",
    "participantChange",
  ] as const)("is true for a content-less %s event", async (itemType) => {
    expect(
      isConversationEvent(await inbound(nativeMessage({ itemType })))
    ).toBe(true);
  });

  it("is false for an unsupported message of another item type", async () => {
    expect(
      isConversationEvent(await inbound(nativeMessage({ itemType: "normal" })))
    ).toBe(false);
    expect(
      isConversationEvent(await inbound(nativeMessage({ itemType: "unknown" })))
    ).toBe(false);
  });

  it("is false for a chat action that carries readable text", async () => {
    const message = await inbound(
      nativeMessage({
        content: {
          attachments: [],
          formatting: [],
          mentions: [],
          text: "Taylor named the group Lunch",
        },
        itemType: "groupNameChange",
      })
    );
    expect(message.content.type).toBe("text");
    expect(isConversationEvent(message)).toBe(false);
  });

  it("is false for an ordinary text message", async () => {
    const message = await inbound(
      nativeMessage({
        content: { attachments: [], formatting: [], mentions: [], text: "hi" },
      })
    );
    expect(isConversationEvent(message)).toBe(false);
  });
});

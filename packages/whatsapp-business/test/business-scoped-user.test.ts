import type { WhatsAppClient } from "@photon-ai/whatsapp-business";
import type { Content } from "@spectrum-ts/core";
import { collectUntilIdle } from "@spectrum-ts/test-support/timing";
import { describe, expect, it, vi } from "vitest";
import { messages, replyToMessage, send } from "@/messages";
import type { WhatsAppClients, WhatsAppMessage } from "@/types";

// Business-scoped user IDs, in the format of Meta's examples.
const USER_ID = "US.13491208655302741918";
const OTHER_USER_ID = "US.24502319766413852029";
const PARENT_USER_ID = "US.ENT.11815799212886844830";
const PHONE = "15551234567";
const TIMESTAMP = new Date("2026-12-03T07:20:07.000Z");

// Drives the real inbound path — messages() -> clientStream -> toMessages —
// with a fake client whose event stream yields the given raw messages.
const fakeClient = (inbounds: unknown[]): WhatsAppClient => {
  const filtered = {
    async *[Symbol.asyncIterator]() {
      for (const inbound of inbounds) {
        yield { type: "message", message: inbound };
      }
    },
    close: async () => undefined,
  };
  return {
    events: { subscribe: () => ({ filter: () => filtered }) },
  } as unknown as WhatsAppClient;
};

// The messages stream stays open when a line's event stream ends, so collect
// until it goes idle rather than waiting for EOF.
const receiveAll = (client: WhatsAppClient): Promise<WhatsAppMessage[]> =>
  collectUntilIdle(messages([client]));

const textEvent = (sender: { from: string; fromUserId?: string }) => ({
  id: "wamid.TEXT1",
  ...sender,
  timestamp: TIMESTAMP,
  content: { type: "text", body: "hi" },
});

const reactionEvent = (fromUserId: string, emoji: string, id: string) => ({
  id,
  from: "",
  fromUserId,
  timestamp: TIMESTAMP,
  content: {
    type: "reaction",
    reaction: { messageId: "wamid.TARGET1", emoji },
  },
});

const fakeClients = () => {
  const sendSpy = vi.fn().mockResolvedValue({ messageId: "wamid.OUT1" });
  const clients = [
    { messages: { send: sendSpy } },
  ] as unknown as WhatsAppClients;
  return { clients, sendSpy };
};

const text = { type: "text", text: "Your account is linked." } as Content;

describe("whatsapp users identified by business-scoped user ID", () => {
  it("identifies a sender Meta gives no phone number by business-scoped user ID", async () => {
    const [received] = await receiveAll(
      fakeClient([textEvent({ from: "", fromUserId: USER_ID })])
    );

    expect(received?.sender).toEqual({
      id: USER_ID,
      businessScopedUserId: USER_ID,
    });
    expect(received?.space).toEqual({ id: USER_ID });
  });

  it("keeps the phone number as the id when Meta sends both", async () => {
    const [received] = await receiveAll(
      fakeClient([textEvent({ from: PHONE, fromUserId: USER_ID })])
    );

    expect(received?.sender).toEqual({
      id: PHONE,
      businessScopedUserId: USER_ID,
    });
    expect(received?.space).toEqual({ id: PHONE });
  });

  it("gives every item of a captioned image the sender's business-scoped user ID", async () => {
    const [received] = await receiveAll(
      fakeClient([
        {
          id: "wamid.CAPTION1",
          from: "",
          fromUserId: USER_ID,
          timestamp: TIMESTAMP,
          content: {
            type: "image",
            media: {
              id: "983666494500094",
              mimeType: "image/jpeg",
              caption: "link my account",
            },
          },
        },
      ])
    );

    const content = received?.content;
    if (content?.type !== "group") {
      throw new Error(`expected group content, got ${content?.type}`);
    }
    for (const item of content.items) {
      expect(item.sender).toEqual({
        id: USER_ID,
        businessScopedUserId: USER_ID,
      });
      expect(item.space).toEqual({ id: USER_ID });
    }
  });

  it("keeps the reactions of two senders without phone numbers apart", async () => {
    const received = await receiveAll(
      fakeClient([
        reactionEvent(USER_ID, "\u{1F44D}", "wamid.REACT1"),
        reactionEvent(OTHER_USER_ID, "\u{2764}\u{FE0F}", "wamid.REACT2"),
        reactionEvent(USER_ID, "", "wamid.REMOVE1"),
      ])
    );

    // The removal reports the first sender's own reaction, not the reaction
    // the second sender added in between.
    expect(received[2]?.content).toMatchObject({
      type: "unsend",
      target: {
        id: "wamid.REACT1",
        content: { type: "reaction", emoji: "\u{1F44D}" },
      },
    });
  });

  it("sends to a business-scoped user ID as recipient", async () => {
    const { clients, sendSpy } = fakeClients();

    await send(clients, USER_ID, text);

    expect(sendSpy).toHaveBeenCalledWith({
      recipient: USER_ID,
      text: "Your account is linked.",
    });
  });

  it("sends to a parent business-scoped user ID as recipient", async () => {
    const { clients, sendSpy } = fakeClients();

    await send(clients, PARENT_USER_ID, text);

    expect(sendSpy).toHaveBeenCalledWith({
      recipient: PARENT_USER_ID,
      text: "Your account is linked.",
    });
  });

  it("replies to a business-scoped user ID as recipient", async () => {
    const { clients, sendSpy } = fakeClients();

    await replyToMessage(clients, USER_ID, "wamid.TARGET1", text);

    expect(sendSpy).toHaveBeenCalledWith({
      recipient: USER_ID,
      replyTo: "wamid.TARGET1",
      text: "Your account is linked.",
    });
  });

  it("sends to a phone number as to", async () => {
    const { clients, sendSpy } = fakeClients();

    await send(clients, PHONE, text);

    expect(sendSpy).toHaveBeenCalledWith({
      to: PHONE,
      text: "Your account is linked.",
    });
  });
});

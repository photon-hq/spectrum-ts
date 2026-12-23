import type { AdvancedIMessage } from "@photon-ai/advanced-imessage/grpc";
import { type Content, type Message, poll, text } from "@spectrum-ts/core";
import {
  asAttachment,
  asContact,
  asGroup,
  asRichlink,
  asText,
  asVoice,
} from "@spectrum-ts/core/authoring";
import { describe, expect, it, vi } from "vitest";
import { asCustomizedMiniApp } from "@/content/customized-mini-app";
import { effect, messageEffects } from "@/content/effect";
import { sendCustomizedMiniApp } from "@/remote/customized-mini-app";
import { reactToMessage } from "@/remote/reactions";
import { replyToMessage, send } from "@/remote/send";
import { sendStreamText } from "@/remote/stream-text";
import type { IMessageMessage } from "@/types";

const CHAT = "any;-;+15550100";
const ID = "order-1";

const makeRemote = () => {
  const message = () =>
    Promise.resolve({ guid: "msg-guid", dateCreated: new Date(0) });
  const calls = {
    create: vi.fn((..._args: unknown[]) =>
      Promise.resolve({ pollMessageGuid: "poll-guid" })
    ),
    edit: vi.fn((..._args: unknown[]) => message()),
    sendAttachment: vi.fn((..._args: unknown[]) => message()),
    sendCustomizedMiniApp: vi.fn((..._args: unknown[]) => message()),
    sendMultipart: vi.fn((..._args: unknown[]) => message()),
    sendText: vi.fn((..._args: unknown[]) => message()),
    setReaction: vi.fn((..._args: unknown[]) => message()),
  };
  const remote = {
    attachments: {
      upload: () => Promise.resolve({ attachment: { guid: "att-guid" } }),
    },
    messages: calls,
    polls: calls,
  } as unknown as AdvancedIMessage;
  return { calls, remote };
};

const photo = () =>
  asAttachment({
    id: "a1",
    name: "photo.png",
    mimeType: "image/png",
    read: () => Promise.resolve(Buffer.from("x")),
    stream: () => Promise.reject(new Error("unused")),
  });

const withId = expect.objectContaining({ clientMessageId: ID });

describe("clientMessageId", () => {
  it.each([
    ["text", () => asText("hi"), "sendText"],
    ["rich link", () => asRichlink({ url: "https://x.test" }), "sendText"],
    ["attachment", photo, "sendAttachment"],
    ["contact", () => asContact({ name: { first: "A" } }), "sendAttachment"],
    [
      "voice",
      () =>
        asVoice({
          mimeType: "audio/mp4",
          read: () => Promise.resolve(Buffer.from("x")),
          stream: () => Promise.reject(new Error("unused")),
        }),
      "sendAttachment",
    ],
    ["poll", () => poll("Lunch?", ["Yes", "No"]).build(), "create"],
    ["effect", () => effect("hi", messageEffects.slam).build(), "sendText"],
    [
      "group",
      () =>
        asGroup({
          items: [asText("hi"), photo()].map(
            (content) => ({ id: "", content }) as unknown as Message
          ),
        }),
      "sendMultipart",
    ],
  ] as const)("reaches the server for %s", async (_name, build, method) => {
    const { calls, remote } = makeRemote();
    const content: Content = await build();

    await send(remote, CHAT, content, ID);

    expect(calls[method]).toHaveBeenCalledOnce();
    expect(calls[method].mock.calls[0]?.at(-1)).toEqual(withId);
  });

  it("is kept next to the reply target", async () => {
    const { calls, remote } = makeRemote();

    await replyToMessage(remote, CHAT, "target", asText("hi"), ID);

    expect(calls.sendText).toHaveBeenCalledExactlyOnceWith(CHAT, "hi", {
      clientMessageId: ID,
      replyTo: "target",
    });
  });

  it("is kept next to a reaction's part index", async () => {
    const { calls, remote } = makeRemote();
    const target = {
      id: "p:1/parent",
      parentId: "parent",
      partIndex: 1,
      content: asText("hi"),
    } as unknown as IMessageMessage;

    await reactToMessage(remote, CHAT, target, "👍", ID);

    expect(calls.setReaction.mock.calls[0]?.at(-1)).toEqual({
      clientMessageId: ID,
      partIndex: 1,
    });
  });

  it("marks only the first send of a stream, not its edits", async () => {
    const { calls, remote } = makeRemote();
    const content = await text(
      (async function* () {
        yield "Hel";
        yield "lo";
      })()
    ).build();
    if (content.type !== "streamText") {
      throw new Error("expected streamText content");
    }

    await sendStreamText(remote, CHAT, content, ID);

    expect(calls.sendText).toHaveBeenCalledExactlyOnceWith(CHAT, "Hel", {
      clientMessageId: ID,
    });
    expect(calls.edit).toHaveBeenCalledExactlyOnceWith(
      CHAT,
      "msg-guid",
      "Hello"
    );
  });

  it("reaches the server for mini app cards", async () => {
    const { calls, remote } = makeRemote();
    const card = asCustomizedMiniApp({
      appName: "Demo",
      extensionBundleId: "test.demo.MessagesExtension",
      layout: { caption: "Demo" },
      teamId: "ABCDE12345",
      url: "https://x.test",
    });

    await sendCustomizedMiniApp(remote, CHAT, card, ID);

    expect(calls.sendCustomizedMiniApp.mock.calls[0]?.at(-1)).toEqual(withId);
  });
});

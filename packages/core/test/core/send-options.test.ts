import { stubCloud } from "@spectrum-ts/test-support/cloud";
import { baseConfig, makeQueue } from "@spectrum-ts/test-support/platform";
import { describe, expect, it, vi } from "vitest";
import z from "zod";
import { markdown } from "@/content/markdown";
import type { Content, ContentInput } from "@/content/types";
import { definePlatform } from "@/platform/define";
import type { ProviderMessage } from "@/platform/types";
import { Spectrum } from "@/spectrum";
import type { SendOptions } from "@/types/space";
import { UnsupportedError } from "@/utils/errors";

stubCloud();

const SINGLE_MESSAGE = /identifies a single message/;
const BLANK_ID = /must not be blank/;

const setup = async (name: string, rejects?: Content["type"]) => {
  const send = vi.fn(
    ({ content }: { content: Content; options?: SendOptions }) =>
      content.type === rejects
        ? Promise.reject(UnsupportedError.content(content.type, name))
        : Promise.resolve({
            id: "sent-1",
            content,
            space: { id: "s1" },
            timestamp: new Date(0),
          })
  );
  const queue = makeQueue<ProviderMessage<{ id: string }, { id: string }>>();
  const platform = definePlatform(name, {
    config: z.object({}),
    lifecycle: { createClient: () => Promise.resolve({}) },
    user: { resolve: ({ input }) => Promise.resolve({ id: input.userID }) },
    space: { create: () => Promise.resolve({ id: "s1" }) },
    messages: () => queue.iter,
    send,
  });
  const app = await Spectrum({
    ...baseConfig,
    providers: [platform.config({})],
  });
  const space = await platform(app).space.get("s1");
  const stop = async () => {
    queue.close();
    await app.stop();
  };
  return { send, space, stop };
};

describe("space.send options", () => {
  it("forwards clientMessageId to the provider and returns one message", async () => {
    const { send, space, stop } = await setup("options_forwarded");
    try {
      const sent = await space.send("hi", { clientMessageId: "order-1" });

      expect(sent?.id).toBe("sent-1");
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0].options).toEqual({
        clientMessageId: "order-1",
      });
    } finally {
      await stop();
    }
  });

  it("keeps the same id when markdown falls back to plain text", async () => {
    const { send, space, stop } = await setup("options_fallback", "markdown");
    try {
      await space.send(markdown("**hi**"), { clientMessageId: "order-1" });

      expect(
        send.mock.calls.map(([call]) => [
          call.content.type,
          call.options?.clientMessageId,
        ])
      ).toEqual([
        ["markdown", "order-1"],
        ["text", "order-1"],
      ]);
    } finally {
      await stop();
    }
  });

  it("keeps each send's id when the caller mutates a reused object", async () => {
    const { send, space, stop } = await setup("options_mutated");
    try {
      const options = { clientMessageId: "order-1" };
      const first = space.send("one", options);
      options.clientMessageId = "order-2";
      await Promise.all([first, space.send("two", options)]);

      expect(
        send.mock.calls.map(([call]) => call.options?.clientMessageId)
      ).toEqual(["order-1", "order-2"]);
    } finally {
      await stop();
    }
  });

  it("leaves options out when the caller passes none", async () => {
    const { send, space, stop } = await setup("options_absent");
    try {
      await space.send("one", "two");

      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0]?.[0]).not.toHaveProperty("options");
    } finally {
      await stop();
    }
  });

  it("rejects one id shared by several messages before sending any", async () => {
    const { send, space, stop } = await setup("options_shared");
    try {
      const untypedSend = space.send as (
        ...args: (ContentInput | SendOptions)[]
      ) => Promise<unknown>;

      await expect(
        untypedSend("one", "two", { clientMessageId: "order-1" })
      ).rejects.toThrow(SINGLE_MESSAGE);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  });

  it("rejects a blank id, which would silently turn deduplication off", async () => {
    const { send, space, stop } = await setup("options_blank");
    try {
      await expect(space.send("hi", { clientMessageId: " " })).rejects.toThrow(
        BLANK_ID
      );
      expect(send).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  });
});

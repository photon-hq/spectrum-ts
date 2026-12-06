import { stubCloud } from "@spectrum-ts/test-support/cloud";
import { baseConfig, makeQueue } from "@spectrum-ts/test-support/platform";
import { describe, expect, it } from "vitest";
import z from "zod";
import { definePlatform } from "@/platform/define";
import type { ProviderMessage } from "@/platform/types";
import { Spectrum } from "@/spectrum";

stubCloud();

type InboundRecord = ProviderMessage<
  { id: string },
  { id: string },
  { partIndex: number }
>;

// The platform's message schema only accepts a non-negative `partIndex`, so a
// record with `partIndex: -1` fails to build — the same way a negative
// iMessage `targetPartIndex` did in production.
const makeProvider = (name: string, records: InboundRecord[]) => {
  const queue = makeQueue<InboundRecord>();
  for (const item of records) {
    queue.push(item);
  }
  return definePlatform(name, {
    config: z.object({}),
    lifecycle: {
      createClient: () => Promise.resolve({}),
    },
    user: { resolve: ({ input }) => Promise.resolve({ id: input.userID }) },
    space: {
      create: ({ input }) =>
        Promise.resolve({ id: input.users[0]?.id ?? "s1" }),
    },
    message: {
      schema: z.object({ partIndex: z.number().int().nonnegative() }),
    },
    messages: () => queue.iter,
    send: () => Promise.resolve(undefined),
  });
};

const textRecord = (id: string, partIndex: number): InboundRecord => ({
  id,
  content: { type: "text", text: id },
  partIndex,
  sender: { id: "u1" },
  space: { id: "s1" },
  timestamp: new Date(0),
});

describe("inbound record that fails to build", () => {
  it("is skipped and the stream keeps delivering later messages", async () => {
    const provider = makeProvider("unbuildable_inbound", [
      textRecord("bad", -1),
      textRecord("good", 0),
    ]);
    const app = await Spectrum({
      ...baseConfig,
      providers: [provider.config({})],
    });

    try {
      const iterator = app.messages[Symbol.asyncIterator]();
      const next = await iterator.next();

      expect(next.done).toBe(false);
      expect(next.value?.[1].id).toBe("good");
    } finally {
      await app.stop();
    }
  });
});

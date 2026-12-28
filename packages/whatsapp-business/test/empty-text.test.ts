import type { WhatsAppClient } from "@photon-ai/whatsapp-business";
import { collectUntilIdle } from "@spectrum-ts/test-support/timing";
import { describe, expect, it, vi } from "vitest";
import { messages } from "@/messages";

const streamLog = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock("@photon-ai/otel", async (original) => {
  const actual = await original<typeof import("@photon-ai/otel")>();
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args);
      return args[0] === "spectrum.whatsapp.stream"
        ? { ...logger, ...streamLog }
        : logger;
    },
  };
});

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

const textEvent = (
  id: string,
  body: string,
  overrides: Record<string, unknown> = {}
) => ({
  id,
  from: "15551234567",
  timestamp: new Date("2026-12-07T21:10:46.000Z"),
  content: { type: "text", body },
  ...overrides,
});

describe("whatsapp inbound empty text", () => {
  it("skips empty text messages without a warning and keeps the stream going", async () => {
    // The stream stays open when a line's event stream ends, so collect until
    // it goes idle rather than waiting for EOF.
    const received = await collectUntilIdle(
      messages([
        fakeClient([
          textEvent("wamid.EMPTY1", "", { context: { forwarded: true } }),
          textEvent("wamid.EMPTY2", ""),
          textEvent("wamid.SPACES1", "   "),
          textEvent("wamid.OK1", "still here"),
        ]),
      ])
    );

    expect(received.map((m) => m.id)).toEqual(["wamid.SPACES1", "wamid.OK1"]);
    expect(received[0]?.content).toMatchObject({ type: "text", text: "   " });
    expect(received[1]?.content).toMatchObject({
      type: "text",
      text: "still here",
    });
    expect(streamLog.warn).not.toHaveBeenCalled();
    expect(streamLog.info.mock.calls).toEqual([
      [
        "skipping empty whatsapp text message",
        { "spectrum.whatsapp.message_id": "wamid.EMPTY1" },
      ],
      [
        "skipping empty whatsapp text message",
        { "spectrum.whatsapp.message_id": "wamid.EMPTY2" },
      ],
    ]);
  });
});

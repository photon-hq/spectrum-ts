import type { IdempotencyOptions } from "@photon-ai/advanced-imessage/grpc";

export const idempotencyOption = (
  clientMessageId: string | undefined
): IdempotencyOptions => (clientMessageId ? { clientMessageId } : {});

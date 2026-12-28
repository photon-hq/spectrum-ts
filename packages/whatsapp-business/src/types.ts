import type { WhatsAppClient } from "@photon-ai/whatsapp-business";
import type { SchemaMessage } from "@spectrum-ts/core";
import z from "zod";

// Direct-mode credentials fall back to `SPECTRUM_WHATSAPP_BUSINESS_*` env vars
// (explicit config wins), applied automatically by `definePlatform` from the
// platform id. A complete env set — access token + phone number id — satisfies
// `directConfig` even when `whatsappBusiness.config()` is called empty, so the
// union resolves to direct mode; a partial set fails `directConfig` and falls
// through to `cloudConfig`.
const directConfig = z.object({
  accessToken: z.string().min(1),
  appSecret: z.string().optional(),
  phoneNumberId: z.string().min(1),
});

const cloudConfig = z.object({}).strict();

export const configSchema = z.union([directConfig, cloudConfig]);

export type WhatsAppConfig = z.infer<typeof configSchema>;
export type WhatsAppClients = WhatsAppClient[];

export const isCloudConfig = (
  config: WhatsAppConfig
): config is z.infer<typeof cloudConfig> => !("accessToken" in config);

export const userSchema = z.object({
  // The user's business-scoped user ID, e.g. "US.13491208655302741918", on
  // every message Meta sends one with. A user whose phone number Meta doesn't
  // share has it as their id; it tells an app that a user later seen by phone
  // number is the same user.
  businessScopedUserId: z.string().optional(),
});

export const spaceSchema = z.object({
  id: z.string(),
});

export type WhatsAppMessage = SchemaMessage<
  typeof userSchema,
  typeof spaceSchema
>;

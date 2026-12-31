import { createClient } from "@photon-ai/whatsapp-business";
import { definePlatform, UnsupportedError } from "@spectrum-ts/core";
import { createCloudClients, disposeCloudAuth } from "./auth";
import {
  DEFAULT_STATUS_BUFFER_LIMIT,
  messageStatus,
  type WhatsAppStatusUpdate,
} from "./events";
import { setLineId } from "./lines";
import { messages, send } from "./messages";
import {
  configSchema,
  isCloudConfig,
  spaceSchema,
  userSchema,
  type WhatsAppClients,
} from "./types";

// biome-ignore lint/performance/noBarrelFile: provider entrypoint exports its public helpers
export {
  asWhatsAppTemplate,
  isWhatsAppTemplate,
  type WhatsAppTemplate,
  type WhatsAppTemplateInput,
  whatsappTemplate,
  whatsappTemplateSchema,
} from "./content/template";
export { WhatsAppPartialSendError } from "./errors/partial-send";
export type {
  WhatsAppApiError,
  WhatsAppMessageStatus,
  WhatsAppStatusConversation,
  WhatsAppStatusPricing,
  WhatsAppStatusUpdate,
} from "./events";

const PLATFORM_ID = "whatsapp_business";

export const whatsappBusiness = definePlatform(PLATFORM_ID, {
  config: configSchema,

  lifecycle: {
    createClient: async ({
      config,
      projectId,
      projectSecret,
      signal,
    }): Promise<WhatsAppClients> => {
      if (!isCloudConfig(config)) {
        const client = createClient({
          accessToken: config.accessToken,
          appSecret: config.appSecret ?? "",
          phoneNumberId: config.phoneNumberId,
        });
        setLineId(client, config.phoneNumberId);
        return [client];
      }

      if (!(projectId && projectSecret)) {
        throw new Error(
          "WhatsApp Business cloud mode requires projectId and projectSecret. " +
            "Either pass credentials to Spectrum(), or provide direct credentials: " +
            "whatsappBusiness.config({ accessToken, phoneNumberId })"
        );
      }

      return await createCloudClients(projectId, projectSecret, signal);
    },

    destroyClient: async ({ client }) => {
      await disposeCloudAuth(client);
    },
  },

  user: {
    schema: userSchema,
    resolve: async ({ input }) => ({ id: input.userID }),
  },

  space: {
    schema: spaceSchema,
    create: async ({ input }) => {
      if (input.users.length === 0) {
        throw new Error("WhatsApp space creation requires at least one user");
      }
      if (input.users.length > 1) {
        throw UnsupportedError.action(
          "space.create",
          PLATFORM_ID,
          "only 1:1 conversations are supported"
        );
      }
      const user = input.users[0];
      if (!user) {
        throw new Error("WhatsApp space creation requires a user");
      }
      return { id: user.id };
    },
  },

  messages: ({ client }) => messages(client),

  events: {
    messageStatus: {
      producer: ({ client }) => messageStatus(client),
      buffer: {
        maxBuffered: DEFAULT_STATUS_BUFFER_LIMIT,
        preserve: (update: WhatsAppStatusUpdate) => update.status === "failed",
      },
    },
  },

  send: async ({ space, content, client }) =>
    await send(client, space.id, content),
});

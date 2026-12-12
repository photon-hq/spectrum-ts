import { setTimeout as sleep } from "node:timers/promises";
import type {
  IMessageSDK,
  Message as LocalIMessage,
} from "@photon-ai/imessage-kit";
import { type Content, type ManagedStream, stream } from "@spectrum-ts/core";
import {
  asCustom,
  asReply,
  asText,
  type ProviderMessageRecord,
} from "@spectrum-ts/core/authoring";
import { appleAudioMimeType } from "../../../imessage/src/shared/audio";
import {
  ATTACHMENT_PLACEHOLDER,
  hasUsableTextPart,
  toOrderedParts,
} from "../../../imessage/src/shared/inbound-parts";
import type { IMessageMessage } from "../types";
import { localAttachmentContent } from "./attachments";

const ATTACHMENT_JOIN_RETRY_DELAY_MS = 250;
const ATTACHMENT_JOIN_RETRY_LIMIT = 8;
const ATTACHMENT_JOIN_FETCH_LIMIT = 10;

const hasAttachmentPlaceholder = (message: LocalIMessage): boolean =>
  message.text?.includes(ATTACHMENT_PLACEHOLDER) ?? false;

const isPendingAttachmentJoin = (message: LocalIMessage): boolean =>
  message.attachments.length === 0 &&
  (message.hasAttachments || hasAttachmentPlaceholder(message));

const replyTargetId = (message: LocalIMessage): string | undefined =>
  message.threadRootMessageId ?? undefined;

const voiceAttachmentId = (message: LocalIMessage): string | undefined => {
  if (!message.isAudioMessage) {
    return;
  }
  return message.attachments.find((attachment) =>
    appleAudioMimeType(attachment)
  )?.id;
};

const stubReplyTarget = (
  space: IMessageMessage["space"],
  targetId: string
): ProviderMessageRecord => ({
  id: targetId,
  content: asCustom({ imessage_type: "reply-target", stub: true }),
  space,
});

const asProviderReply = (
  content: Content,
  target: ProviderMessageRecord
): Content =>
  asReply({
    content: content as Parameters<typeof asReply>[0]["content"],
    target: target as unknown as Parameters<typeof asReply>[0]["target"],
  });

const wrapReply = (
  messages: IMessageMessage[],
  targetId: string | undefined
): IMessageMessage[] => {
  if (!targetId) {
    return messages;
  }
  return messages.map((message) => ({
    ...message,
    content: asProviderReply(
      message.content,
      stubReplyTarget(message.space, targetId)
    ),
  }));
};

const refetchUntilAttachmentsSettle = async (
  client: IMessageSDK,
  message: LocalIMessage
): Promise<LocalIMessage> => {
  if (!message.chatId) {
    return message;
  }

  for (let attempt = 0; attempt < ATTACHMENT_JOIN_RETRY_LIMIT; attempt += 1) {
    await sleep(ATTACHMENT_JOIN_RETRY_DELAY_MS);
    let rows: readonly LocalIMessage[];
    try {
      rows = await client.getMessages({
        chatId: message.chatId,
        limit: ATTACHMENT_JOIN_FETCH_LIMIT,
        since: message.createdAt,
      });
    } catch {
      continue;
    }
    const refreshed = rows.find((row) => row.id === message.id);
    if (refreshed && !isPendingAttachmentJoin(refreshed)) {
      return refreshed;
    }
  }

  return message;
};

export interface ToMessagesOptions {
  /**
   * True once the attachment-join refetch has run out of retries. A message
   * that still has no attachment rows then keeps its text instead of being
   * dropped, e.g. text shared from the iOS share sheet that carries a U+FFFC
   * placeholder for a link preview.
   */
  readonly attachmentsSettled?: boolean;
}

const stripAttachmentPlaceholders = (text: string): string =>
  text.split(ATTACHMENT_PLACEHOLDER).join("").trim();

// A message still waiting on its attachment rows is held back. Once the
// refetch is settled, one that never got any keeps its text.
const resolvePendingAttachmentJoin = (
  message: LocalIMessage,
  options: ToMessagesOptions
): LocalIMessage | undefined => {
  if (!isPendingAttachmentJoin(message)) {
    return message;
  }
  if (!(options.attachmentsSettled && hasUsableTextPart(message.text))) {
    return;
  }
  return { ...message, text: stripAttachmentPlaceholders(message.text ?? "") };
};

export const toMessages = async (
  rawMessage: LocalIMessage,
  options: ToMessagesOptions = {}
): Promise<IMessageMessage[]> => {
  const message = resolvePendingAttachmentJoin(rawMessage, options);
  if (!message) {
    return [];
  }
  const { chatId, chatKind } = message;
  if (!chatId || chatKind === "unknown") {
    return [];
  }

  // Drop rows spectrum's Content union cannot faithfully represent:
  // reactions, group events, and retracts would collapse to empty or
  // Apple-generated pseudo-text otherwise.
  if (
    message.reaction !== null ||
    message.kind !== "text" ||
    message.retractedAt !== null
  ) {
    return [];
  }

  const base: Omit<IMessageMessage, "id" | "content"> = {
    // Local mode exposes only the participant address; no service/country.
    sender: {
      id: message.participant ?? "",
      ...(message.participant ? { address: message.participant } : {}),
    },
    // Local mode has no concept of "which-of-my-phones"; phone is empty.
    space: {
      id: chatId,
      type: chatKind === "group" ? "group" : "dm",
      phone: "",
    },
    timestamp: message.createdAt,
  };
  const targetId = replyTargetId(message);
  const audioAttachmentId = voiceAttachmentId(message);

  if (message.attachments.length > 0) {
    if (!hasUsableTextPart(message.text)) {
      const messages = await Promise.all(
        message.attachments.map(async (att) => ({
          ...base,
          id: `${message.id}:${att.id}`,
          content: await localAttachmentContent(
            att,
            att.id === audioAttachmentId
          ),
        }))
      );
      return wrapReply(messages, targetId);
    }

    const parts = toOrderedParts(message.text, message.attachments);
    const messages: IMessageMessage[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) {
        continue;
      }

      messages.push(
        part.type === "text"
          ? {
              ...base,
              id: `${message.id}:text:${i}`,
              content: asText(part.text),
              partIndex: i,
            }
          : {
              ...base,
              id: `${message.id}:${part.attachment.id}`,
              content: await localAttachmentContent(
                part.attachment,
                part.attachment.id === audioAttachmentId
              ),
              partIndex: i,
            }
      );
    }

    return wrapReply(messages, targetId);
  }

  return wrapReply(
    [
      {
        ...base,
        id: message.id,
        content: { type: "text", text: message.text ?? "" },
      },
    ],
    targetId
  );
};

export const messages = (client: IMessageSDK): ManagedStream<IMessageMessage> =>
  stream((emit, end) => {
    let lastPromise: Promise<void> = Promise.resolve();

    const handleIncoming = async (message: LocalIMessage): Promise<void> => {
      const stableMessage = isPendingAttachmentJoin(message)
        ? await refetchUntilAttachmentsSettle(client, message)
        : message;
      const ms = await toMessages(stableMessage, {
        attachmentsSettled: true,
      });
      for (const m of ms) {
        await emit(m);
      }
    };

    const startPromise = client
      .startWatching({
        onIncomingMessage: (message) => {
          lastPromise = lastPromise
            .then(() => handleIncoming(message))
            .catch(end);
        },
        onError: end,
      })
      .catch(end);

    return async () => {
      await startPromise.catch(() => {});
      await client.stopWatching();
      // The incoming callback is sync (returns undefined), so `stopWatching`
      // does not wait for the `lastPromise` chain: drain it explicitly to
      // avoid `emit`/attachment reads running past teardown.
      await lastPromise.catch(() => {});
    };
  });

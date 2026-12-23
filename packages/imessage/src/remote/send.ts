import type {
  AdvancedIMessage,
  MessageEffect,
  MessagePart,
  Poll,
  Message as SDKMessage,
  SendOptions,
  TextFormatInput,
} from "@photon-ai/advanced-imessage/grpc";
import { type Content, type Message, toVCard } from "@spectrum-ts/core";
import {
  asGroup,
  ensureM4a,
  type ProviderMessageRecord,
} from "@spectrum-ts/core/authoring";
import { unsupportedRemoteContent } from "../shared/errors";
import { vcardFileName } from "../shared/vcard";
import type { IMessageMessage } from "../types";
import { idempotencyOption } from "./idempotency";
import {
  type AttachmentGuid,
  type ChatGuid,
  formatChildId,
  parseChildId,
  toChatGuid,
  toMessageGuid,
} from "./ids";
import {
  type IMessageRenderedMarkdown,
  markdownToIMessageText,
} from "./markdown";
import { toMessageMetadata } from "./message-metadata";

const GROUP_ITEM_ALLOWED: ReadonlySet<Content["type"]> = new Set([
  "text",
  "markdown",
  "attachment",
  "contact",
  "voice",
]);
// Markdown renders to the group's single text part, so it shares the cap.
const GROUP_TEXT_TYPES: ReadonlySet<Content["type"]> = new Set([
  "text",
  "markdown",
]);
const MAX_GROUP_TEXT_ITEMS = 1;

type ReplyTarget = SendOptions["replyTo"];
type OutboundMessageExtras = Omit<
  Partial<IMessageMessage>,
  "content" | "direction" | "id" | "sender" | "space" | "timestamp"
>;

const outboundRecord = (
  spaceId: string,
  id: string,
  content: Content,
  timestamp: Date,
  extras?: OutboundMessageExtras
): ProviderMessageRecord => ({
  id,
  content,
  direction: "outbound",
  space: { id: spaceId },
  timestamp,
  ...extras,
});

const outboundGroupItem = (
  spaceId: string,
  id: string,
  content: Content,
  timestamp: Date,
  partIndex: number,
  parentId: string,
  metadata: OutboundMessageExtras
): IMessageMessage =>
  outboundRecord(spaceId, id, content, timestamp, {
    ...metadata,
    partIndex,
    parentId,
  }) as IMessageMessage;

// SAFETY: asGroup validates only id/content, which these provider records contain.
const providerGroup = (items: IMessageMessage[]): Content =>
  asGroup({ items: items as unknown as Message[] });

type DeliveryOptions = Pick<SendOptions, "clientMessageId" | "replyTo">;

const withDelivery = <T extends object>(
  options: T,
  { clientMessageId, replyTo }: DeliveryOptions
): T & DeliveryOptions => ({
  ...options,
  ...(replyTo ? { replyTo } : {}),
  ...idempotencyOption(clientMessageId),
});

const effectOption = (
  effect: MessageEffect | undefined
): Pick<SendOptions, "effect"> => (effect ? { effect } : {});

const formattingOption = (
  formatting: readonly TextFormatInput[]
): Pick<SendOptions, "formatting"> =>
  formatting.length > 0 ? { formatting } : {};

// Markdown that renders to nothing (e.g. a whitespace-only source) throws
// UnsupportedError so the pipeline's downgrade path handles it exactly like
// platforms without native markdown support.
const renderMarkdown = (markdown: string): IMessageRenderedMarkdown => {
  const rendered = markdownToIMessageText(markdown);
  if (!rendered.text) {
    throw unsupportedRemoteContent(
      "markdown",
      "renders to empty text — nothing to send"
    );
  }
  return rendered;
};

const replyTargetFromId = (messageId: string): ReplyTarget => {
  const childRef = parseChildId(messageId);
  if (childRef) {
    return {
      guid: toMessageGuid(childRef.parentGuid),
      partIndex: childRef.partIndex,
    };
  }
  return toMessageGuid(messageId);
};

const outboundMessage = (
  spaceId: string,
  message: SDKMessage,
  content: Content
): ProviderMessageRecord =>
  outboundRecord(
    spaceId,
    message.guid,
    content,
    message.dateCreated,
    toMessageMetadata(message)
  );

const outboundPoll = (
  spaceId: string,
  poll: Poll,
  content: Content
): ProviderMessageRecord =>
  outboundRecord(spaceId, poll.pollMessageGuid, content, new Date());

const sendVCardAttachment = (
  remote: AdvancedIMessage,
  name: string,
  vcf: string
) =>
  remote.attachments.upload({
    data: Buffer.from(vcf, "utf8"),
    fileName: name,
  });

const sendContactAttachment = async (
  remote: AdvancedIMessage,
  content: Extract<Content, { type: "contact" }>
): Promise<{ guid: AttachmentGuid; name: string }> => {
  const vcf = await toVCard(content);
  const name = vcardFileName(content);
  const upload = await sendVCardAttachment(remote, name, vcf);
  return { guid: upload.attachment.guid, name };
};

const uploadAttachment = async (
  remote: AdvancedIMessage,
  content: Extract<Content, { type: "attachment" }>
): Promise<{ guid: AttachmentGuid; name: string }> => {
  const attachment = await remote.attachments.upload({
    data: await content.read(),
    fileName: content.name,
  });
  return { guid: attachment.attachment.guid, name: content.name };
};

const FILE_EXTENSION = /\.[^./\\]+$/;

// A transcoded upload is M4A whatever the source was, so its name has to say so.
const voiceUploadName = (name: string | undefined, transcoded: boolean) => {
  if (!name) {
    return "voice.m4a";
  }
  return transcoded ? `${name.replace(FILE_EXTENSION, "")}.m4a` : name;
};

const uploadVoice = async (
  remote: AdvancedIMessage,
  content: Extract<Content, { type: "voice" }>
): Promise<{ guid: AttachmentGuid; name: string }> => {
  const source = await content.read();
  const { buffer } = await ensureM4a(source, content.mimeType);
  const name = voiceUploadName(content.name, buffer !== source);
  const attachment = await remote.attachments.upload({
    data: buffer,
    fileName: name,
  });
  return { guid: attachment.attachment.guid, name };
};

const sendContent = async (
  remote: AdvancedIMessage,
  spaceId: string,
  chat: ChatGuid,
  content: Content,
  delivery: DeliveryOptions,
  effect?: MessageEffect
): Promise<ProviderMessageRecord> => {
  switch (content.type) {
    case "effect":
      return sendContent(
        remote,
        spaceId,
        chat,
        content.content,
        delivery,
        content.effect as MessageEffect
      );
    case "text": {
      const message = await remote.messages.sendText(
        chat,
        content.text,
        withDelivery(effectOption(effect), delivery)
      );
      return outboundMessage(spaceId, message, content);
    }
    case "markdown": {
      const rendered = renderMarkdown(content.markdown);
      const message = await remote.messages.sendText(
        chat,
        rendered.text,
        withDelivery(
          {
            ...effectOption(effect),
            ...formattingOption(rendered.formatting),
          },
          delivery
        )
      );
      return outboundMessage(spaceId, message, content);
    }
    case "richlink": {
      const message = await remote.messages.sendText(
        chat,
        content.url,
        withDelivery({ enableLinkPreview: true }, delivery)
      );
      return outboundMessage(spaceId, message, content);
    }
    case "attachment": {
      const { guid } = await uploadAttachment(remote, content);
      const message = await remote.messages.sendAttachment(
        chat,
        guid,
        withDelivery(effectOption(effect), delivery)
      );
      return outboundMessage(spaceId, message, content);
    }
    case "contact": {
      const { guid } = await sendContactAttachment(remote, content);
      const message = await remote.messages.sendAttachment(
        chat,
        guid,
        withDelivery({}, delivery)
      );
      return outboundMessage(spaceId, message, content);
    }
    case "voice": {
      const { guid } = await uploadVoice(remote, content);
      const message = await remote.messages.sendAttachment(
        chat,
        guid,
        withDelivery({ isAudioMessage: true }, delivery)
      );
      return outboundMessage(spaceId, message, content);
    }
    case "poll":
      if (delivery.replyTo) {
        throw unsupportedRemoteContent(
          "poll",
          "polls cannot be sent as replies"
        );
      }
      if (!content.title) {
        throw unsupportedRemoteContent(
          "poll",
          "outbound polls require a title"
        );
      }
      return outboundPoll(
        spaceId,
        await remote.polls.create(
          chat,
          content.title,
          content.options.map((option) => option.title),
          idempotencyOption(delivery.clientMessageId)
        ),
        content
      );
    default:
      throw unsupportedRemoteContent(content.type);
  }
};

export const validateGroupContent = (
  content: Extract<Content, { type: "group" }>
): void => {
  let textCount = 0;
  for (const sub of content.items) {
    const itemType = sub.content.type;
    if (!GROUP_ITEM_ALLOWED.has(itemType)) {
      throw unsupportedRemoteContent(
        "group",
        `"${itemType}" items are not supported inside a group`
      );
    }
    if (GROUP_TEXT_TYPES.has(itemType) && ++textCount > MAX_GROUP_TEXT_ITEMS) {
      throw unsupportedRemoteContent(
        "group",
        `groups can contain at most ${MAX_GROUP_TEXT_ITEMS} text item`
      );
    }
  }
};

const resolvePart = async (
  remote: AdvancedIMessage,
  content: Content
): Promise<MessagePart> => {
  switch (content.type) {
    case "text":
      return { text: content.text };
    case "markdown": {
      const rendered = renderMarkdown(content.markdown);
      return { text: rendered.text, ...formattingOption(rendered.formatting) };
    }
    case "attachment": {
      const { guid, name } = await uploadAttachment(remote, content);
      return { attachmentGuid: guid, attachmentName: name };
    }
    case "contact": {
      const { guid, name } = await sendContactAttachment(remote, content);
      return { attachmentGuid: guid, attachmentName: name };
    }
    case "voice": {
      const { guid, name } = await uploadVoice(remote, content);
      return { attachmentGuid: guid, attachmentName: name };
    }
    default:
      throw unsupportedRemoteContent(content.type);
  }
};

export const send = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: Content,
  clientMessageId?: string
): Promise<ProviderMessageRecord> => {
  const chat = toChatGuid(spaceId);

  if (content.type === "group") {
    validateGroupContent(content);

    const resolved = await Promise.all(
      content.items.map((sub) => resolvePart(remote, sub.content))
    );
    const message = await remote.messages.sendMultipart(
      chat,
      resolved.map((part, idx) => ({ ...part, bubbleIndex: idx })),
      idempotencyOption(clientMessageId)
    );
    const parentGuid = message.guid;
    const timestamp = message.dateCreated;
    const metadata = toMessageMetadata(message);

    const items = content.items.map((sub, idx) =>
      outboundGroupItem(
        spaceId,
        formatChildId(idx, parentGuid),
        sub.content,
        timestamp,
        idx,
        parentGuid,
        metadata
      )
    );

    return outboundRecord(
      spaceId,
      parentGuid,
      providerGroup(items),
      timestamp,
      metadata
    );
  }

  return sendContent(remote, spaceId, chat, content, { clientMessageId });
};

export const replyToMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string,
  content: Content,
  clientMessageId?: string
): Promise<ProviderMessageRecord> => {
  const chat = toChatGuid(spaceId);
  return sendContent(remote, spaceId, chat, content, {
    clientMessageId,
    replyTo: replyTargetFromId(msgId),
  });
};

export const editMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string,
  content: Content
): Promise<void> => {
  if (content.type !== "text") {
    throw unsupportedRemoteContent(
      content.type,
      "only text content can be edited"
    );
  }

  const childRef = parseChildId(msgId);
  await remote.messages.edit(
    toChatGuid(spaceId),
    toMessageGuid(childRef?.parentGuid ?? msgId),
    content.text,
    childRef ? { partIndex: childRef.partIndex } : undefined
  );
};

// Retract a previously-sent message. Apple enforces an ~2-minute unsend
// window — late or repeated unsends reject with the SDK's error, which
// propagates to the caller rather than warn-and-skip.
export const unsendMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string
): Promise<void> => {
  const childRef = parseChildId(msgId);
  await remote.messages.unsend(
    toChatGuid(spaceId),
    toMessageGuid(childRef?.parentGuid ?? msgId),
    childRef ? { partIndex: childRef.partIndex } : undefined
  );
};

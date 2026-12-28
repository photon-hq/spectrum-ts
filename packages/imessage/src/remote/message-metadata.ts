import type {
  Message as AdvancedIMessageMessage,
  AttachmentInfo,
  MessageAppliedReaction,
  MessageMention,
  MessagePlacedSticker,
  MessageReaction,
  MiniAppContent,
  MiniAppLayoutInfo,
  SingleServiceAddressInfo,
  StickerPlacement,
  TextFormat,
} from "@photon-ai/advanced-imessage/grpc";
import type {
  IMessageAppliedReaction,
  IMessageAttachmentMetadata,
  IMessageMention,
  IMessageMiniApp,
  IMessageMiniAppLayout,
  IMessageNativeMessageMetadata,
  IMessagePlacedSticker,
  IMessageReaction,
  IMessageReactionRecord,
  IMessageStickerPlacement,
  IMessageTextFormat,
} from "../types";

const toTextFormat = (format: TextFormat): IMessageTextFormat => ({
  effectName: format.effectName,
  length: format.length,
  start: format.start,
  type: format.type,
});

const toMiniAppLayout = (layout: MiniAppLayoutInfo): IMessageMiniAppLayout => ({
  caption: layout.caption,
  imageSubtitle: layout.imageSubtitle,
  imageTitle: layout.imageTitle,
  subcaption: layout.subcaption,
  summary: layout.summary,
  trailingCaption: layout.trailingCaption,
  trailingSubcaption: layout.trailingSubcaption,
});

// The visible slots also reach the caller as `app` content; the card is kept
// whole here so one object holds everything Apple decoded for the balloon,
// alongside the native-only ids that have no cross-provider equivalent.
const toMiniApp = (
  miniApp: MiniAppContent | undefined
): IMessageMiniApp | undefined =>
  miniApp && {
    appName: miniApp.appName,
    appStoreId: miniApp.appStoreId,
    extensionBundleId: miniApp.extensionBundleId,
    layout: miniApp.layout && toMiniAppLayout(miniApp.layout),
    live: miniApp.live,
    sessionId: miniApp.sessionId,
    teamId: miniApp.teamId,
    url: miniApp.url,
  };

const toMention = (mention: MessageMention): IMessageMention => ({
  address: mention.address,
  length: mention.length,
  start: mention.start,
});

const toAttachmentMetadata = (
  attachment: AttachmentInfo
): IMessageAttachmentMetadata => ({
  companionKind: attachment.companionKind,
  fileName: attachment.fileName,
  guid: attachment.guid,
  isHidden: attachment.isHidden,
  isSticker: attachment.isSticker,
  mimeType: attachment.mimeType,
  originalGuid: attachment.originalGuid,
  totalBytes: attachment.totalBytes,
  transferState: attachment.transferState,
  uti: attachment.uti,
});

const toServiceAddress = (
  sender: SingleServiceAddressInfo
): NonNullable<IMessageAppliedReaction["sender"]> => ({
  address: sender.address,
  country: sender.country,
  service: sender.service,
});

const toReaction = (reaction: MessageReaction): IMessageReaction => ({
  emoji: reaction.emoji,
  kind: reaction.kind,
});

// Apple can report a negative part index (seen: -1) and we don't know what it
// means. The schema only accepts >= 0, so drop it; the server reads a missing
// index as part 0.
const toPartIndex = (index: number | undefined): number | undefined =>
  index !== undefined && index >= 0 ? index : undefined;

const toAppliedReaction = (
  applied: MessageAppliedReaction
): IMessageAppliedReaction => ({
  dateCreated: applied.dateCreated,
  isFromMe: applied.isFromMe,
  messageGuid: applied.messageGuid,
  reaction: toReaction(applied.reaction),
  sender: applied.sender ? toServiceAddress(applied.sender) : undefined,
  targetPartIndex: toPartIndex(applied.targetPartIndex),
});

const toStickerPlacement = (
  placement: StickerPlacement
): IMessageStickerPlacement => ({
  rotation: placement.rotation,
  scale: placement.scale,
  width: placement.width,
  x: placement.x,
  y: placement.y,
});

const toPlacedSticker = (
  placed: MessagePlacedSticker
): IMessagePlacedSticker => ({
  dateCreated: placed.dateCreated,
  isFromMe: placed.isFromMe,
  messageGuid: placed.messageGuid,
  placement: placed.placement
    ? toStickerPlacement(placed.placement)
    : undefined,
  sender: placed.sender ? toServiceAddress(placed.sender) : undefined,
  sticker: placed.sticker ? toAttachmentMetadata(placed.sticker) : undefined,
  targetPartIndex: toPartIndex(placed.targetPartIndex),
});

const toReactionRecord = (
  message: AdvancedIMessageMessage
): IMessageReactionRecord | undefined => {
  if (!(message.reaction && message.reactionTargetGuid)) {
    return;
  }
  return {
    reaction: toReaction(message.reaction),
    selected: message.reactionSelected,
    targetGuid: message.reactionTargetGuid,
    targetPartIndex: toPartIndex(message.reactionTargetPartIndex),
  };
};

/**
 * Copy the curated, developer-actionable subset of an Advanced iMessage
 * message into Spectrum-owned data. Keeping this mapper at the native boundary
 * prevents private Apple fields from leaking through normal messages.
 */
export const toMessageMetadata = (
  native: AdvancedIMessageMessage
): IMessageNativeMessageMetadata => ({
  senderDeviceId:
    typeof native.senderDeviceId === "string"
      ? native.senderDeviceId || undefined
      : undefined,

  dateDelivered: native.dateDelivered,
  dateEdited: native.dateEdited,
  dateExpressiveSendPlayed: native.dateExpressiveSendPlayed,
  datePlayed: native.datePlayed,
  dateRead: native.dateRead,
  dateRetracted: native.dateRetracted,

  isSent: native.isSent,
  isDelivered: native.isDelivered,
  isDeliveredQuietly: native.isDeliveredQuietly,
  didNotifyRecipient: native.didNotifyRecipient,
  isDelayed: native.isDelayed,
  sendErrorCode: native.sendErrorCode,

  nativeText: native.content?.text,
  formatting: native.content?.formatting?.map(toTextFormat) ?? [],
  mentions: native.content?.mentions?.map(toMention) ?? [],
  subject: native.subject,
  balloonBundleId: native.content?.balloonBundleId,
  miniApp: toMiniApp(native.content?.miniApp),
  expressiveSendStyleId: native.content?.expressiveSendStyleId,
  attachmentMetadata:
    native.content?.attachments?.map(toAttachmentMetadata) ?? [],

  appliedReactions: native.appliedReactions?.map(toAppliedReaction) ?? [],
  placedStickers: native.placedStickers?.map(toPlacedSticker) ?? [],
  reactionRecord: toReactionRecord(native),

  itemType: native.itemType,
  groupTitle: native.groupTitle,
  partCount: native.partCount,

  isAutoReply: native.isAutoReply,
  isCorrupt: native.isCorrupt,
  isExpirable: native.isExpirable,
  isServiceMessage: native.isServiceMessage,
  isSpam: native.isSpam,
  isSystemMessage: native.isSystemMessage,
});

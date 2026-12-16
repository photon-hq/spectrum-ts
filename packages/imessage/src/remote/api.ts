import type {
  AdvancedIMessage,
  MiniAppCardSession,
} from "@photon-ai/advanced-imessage/grpc";
import type {
  AddMember,
  Avatar,
  AvatarData,
  Content,
  ManagedStream,
  ProjectData,
  RemoveMember,
  Rename,
  StreamText,
} from "@spectrum-ts/core";
import type { ProviderMessageRecord } from "@spectrum-ts/core/authoring";
import type { Background } from "../content/background";
import type { CustomizedMiniApp } from "../content/customized-mini-app";
import type {
  IMessageHeartbeatHandler,
  IMessageMessage,
  RemoteClient,
} from "../types";
import { getIcon as getRemoteIcon, setIcon as setRemoteIcon } from "./avatar";
import { setBackground as setRemoteBackground } from "./background";
import { shareContactCard as shareRemoteContactCard } from "./contact-card";
import type { IMessageCursorOptions } from "./cursor";
import {
  sendCustomizedMiniApp as sendRemoteCustomizedMiniApp,
  updateCustomizedMiniApp as updateRemoteCustomizedMiniApp,
} from "./customized-mini-app";
import { getMessage as getRemoteMessage } from "./inbound";
import {
  addParticipants as addRemoteParticipants,
  type IMessageParticipant,
  leaveGroup as leaveRemoteGroup,
  listParticipants as listRemoteParticipants,
  removeParticipants as removeRemoteParticipants,
} from "./members";
import type { ProfileSyncGate } from "./profile-sync-gate";
import {
  reactToMessage as reactToRemoteMessage,
  unsendReaction as unsendRemoteReaction,
} from "./reactions";
import { markRead as markRemoteRead } from "./read";
import {
  getDisplayName as getRemoteDisplayName,
  setDisplayName as setRemoteDisplayName,
} from "./rename";
import {
  editMessage as editRemoteMessage,
  replyToMessage as replyToRemoteMessage,
  send as sendRemoteMessage,
  unsendMessage as unsendRemoteMessage,
} from "./send";
import { messages as remoteMessages } from "./stream";
import { sendStreamText as sendRemoteStreamText } from "./stream-text";
import {
  startTyping as startRemoteTyping,
  stopTyping as stopRemoteTyping,
} from "./typing";

export const messages = (
  clients: RemoteClient[],
  projectConfig: ProjectData | undefined,
  profileSyncGate?: ProfileSyncGate | undefined,
  onHeartbeat?: IMessageHeartbeatHandler,
  cursorOptions?: IMessageCursorOptions
): ManagedStream<IMessageMessage> =>
  remoteMessages(
    clients,
    projectConfig,
    profileSyncGate,
    onHeartbeat,
    cursorOptions
  );

export const setBackground = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: Background
): Promise<void> => setRemoteBackground(remote, spaceId, content);

export const sendCustomizedMiniApp = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: CustomizedMiniApp,
  clientMessageId?: string
): Promise<ProviderMessageRecord> =>
  sendRemoteCustomizedMiniApp(remote, spaceId, content, clientMessageId);

export const updateCustomizedMiniApp = async (
  remote: AdvancedIMessage,
  spaceId: string,
  session: MiniAppCardSession,
  content: CustomizedMiniApp
): Promise<ProviderMessageRecord> =>
  updateRemoteCustomizedMiniApp(remote, spaceId, session, content);

export const setDisplayName = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: Rename
): Promise<void> => setRemoteDisplayName(remote, spaceId, content);

export const getDisplayName = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<string | undefined> => getRemoteDisplayName(remote, spaceId);

export const addParticipants = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: AddMember
): Promise<void> => addRemoteParticipants(remote, spaceId, content);

export const removeParticipants = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: RemoveMember
): Promise<void> => removeRemoteParticipants(remote, spaceId, content);

export const leaveGroup = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<void> => leaveRemoteGroup(remote, spaceId);

export const listParticipants = async (
  remote: AdvancedIMessage,
  spaceId: string,
  selfPhone: string
): Promise<IMessageParticipant[]> =>
  listRemoteParticipants(remote, spaceId, selfPhone);

export const getIcon = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<AvatarData | undefined> => getRemoteIcon(remote, spaceId);

export const setIcon = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: Avatar
): Promise<void> => setRemoteIcon(remote, spaceId, content);

export const markRead = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<void> => {
  await markRemoteRead(remote, spaceId);
};

export const shareContactCard = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<void> => {
  await shareRemoteContactCard(remote, spaceId);
};

export const startTyping = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<void> => {
  await startRemoteTyping(remote, spaceId);
};

export const stopTyping = async (
  remote: AdvancedIMessage,
  spaceId: string
): Promise<void> => {
  await stopRemoteTyping(remote, spaceId);
};

export const send = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: Content,
  clientMessageId?: string
): Promise<ProviderMessageRecord> =>
  sendRemoteMessage(remote, spaceId, content, clientMessageId);

export const sendStreamText = async (
  remote: AdvancedIMessage,
  spaceId: string,
  content: StreamText,
  clientMessageId?: string
): Promise<ProviderMessageRecord> =>
  sendRemoteStreamText(remote, spaceId, content, clientMessageId);

export const replyToMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string,
  content: Content,
  clientMessageId?: string
): Promise<ProviderMessageRecord> =>
  replyToRemoteMessage(remote, spaceId, msgId, content, clientMessageId);

export const editMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string,
  content: Content
): Promise<void> => editRemoteMessage(remote, spaceId, msgId, content);

export const reactToMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  target: IMessageMessage,
  reaction: string,
  clientMessageId?: string
): Promise<ProviderMessageRecord> =>
  reactToRemoteMessage(remote, spaceId, target, reaction, clientMessageId);

export const unsendMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string
): Promise<void> => unsendRemoteMessage(remote, spaceId, msgId);

export const unsendReaction = async (
  remote: AdvancedIMessage,
  spaceId: string,
  target: IMessageMessage,
  reaction: string
): Promise<void> => unsendRemoteReaction(remote, spaceId, target, reaction);

export const getMessage = async (
  remote: AdvancedIMessage,
  spaceId: string,
  msgId: string,
  phone: string
): Promise<IMessageMessage | undefined> =>
  getRemoteMessage(remote, spaceId, msgId, phone);

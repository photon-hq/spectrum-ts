import type { IMessageMessage } from "./types";

const UNSUPPORTED_MESSAGE_TYPE = "unsupported-message";

// Native item types that describe a change to the conversation itself (a
// shared Name & Photo, a group rename, members joining or leaving). They
// carry no user-authored content.
const CONVERSATION_EVENT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "chatAction",
  "groupNameChange",
  "participantChange",
]);

/**
 * True when an inbound message is a content-less conversation event rather than
 * something a person wrote: the provider could not map it to readable content
 * (it arrives as `custom` content with `imessage_type: "unsupported-message"`)
 * and its native `itemType` is `chatAction`, `groupNameChange` or
 * `participantChange`.
 *
 * Agents can use it to avoid starting a conversational turn (and answering "I
 * couldn't read that message") for these events. Messages with readable
 * content, and unsupported messages of any other item type, return `false`.
 */
export const isConversationEvent = (message: IMessageMessage): boolean => {
  const { content, itemType } = message;
  if (content.type !== "custom" || itemType === undefined) {
    return false;
  }
  const raw = content.raw as { imessage_type?: unknown } | null | undefined;
  return (
    raw?.imessage_type === UNSUPPORTED_MESSAGE_TYPE &&
    CONVERSATION_EVENT_ITEM_TYPES.has(itemType)
  );
};

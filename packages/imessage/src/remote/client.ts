import type { AdvancedIMessage } from "@photon-ai/advanced-imessage/grpc";
import { getCloudRecover } from "../auth";
import { type RemoteClient, SHARED_PHONE } from "../types";

export const isSharedMode = (clients: RemoteClient[]): boolean =>
  clients.length === 1 && clients[0]?.phone === SHARED_PHONE;

export const availablePhones = (clients: RemoteClient[]): string[] =>
  clients.map((c) => c.phone);

const findClient = (
  clients: RemoteClient[],
  phone: string
): AdvancedIMessage | undefined => {
  // Shared mode: a single client serves every conversation regardless of
  // the phone arg, since the SDK exposes no per-number routing in this mode.
  if (isSharedMode(clients)) {
    const entry = clients[0];
    if (!entry) {
      throw new Error("No iMessage clients configured");
    }
    return entry.client;
  }
  return clients.find((c) => c.phone === phone)?.client;
};

export const clientForPhone = async (
  clients: RemoteClient[],
  phone: string
): Promise<AdvancedIMessage> => {
  const known = findClient(clients, phone);
  if (known) {
    return known;
  }
  // A line provisioned after startup only appears at the next token renewal.
  // Re-minting now lets a long-lived process send on it straight away instead
  // of failing until then.
  const refresh = getCloudRecover(clients);
  if (refresh) {
    await refresh();
    const refreshed = findClient(clients, phone);
    if (refreshed) {
      return refreshed;
    }
  }
  const list = availablePhones(clients).join(", ") || "<none>";
  throw new Error(
    `No iMessage client serves phone ${phone}. Available: ${list}`
  );
};

export const randomPhone = (clients: RemoteClient[]): string => {
  if (clients.length === 0) {
    throw new Error("No iMessage phones configured for this account");
  }
  if (isSharedMode(clients)) {
    return SHARED_PHONE;
  }
  const entry = clients[Math.floor(Math.random() * clients.length)];
  if (!entry) {
    throw new Error("No iMessage phones configured for this account");
  }
  return entry.phone;
};

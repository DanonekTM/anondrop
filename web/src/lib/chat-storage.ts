// Everything the chat keeps in the browser goes through here, so Evacuate can wipe it all.
// All keys share one prefix; the room key K itself is never stored.

export const CHAT_STORAGE_PREFIX = "anondrop-chat:";

const adminKeyKey = (roomId: string) => `${CHAT_STORAGE_PREFIX}${roomId}:admin`;

export function saveAdminKey(roomId: string, adminKey: string) {
  sessionStorage.setItem(adminKeyKey(roomId), adminKey);
}

export function loadAdminKey(roomId: string): string | null {
  return sessionStorage.getItem(adminKeyKey(roomId));
}

export interface Handoff {
  roomId: string;
  password: string;
  name: string;
}

// Memory only: lets the creator enter their new room without retyping the password.
let handoff: Handoff | undefined;

export function setHandoff(h: Handoff) {
  handoff = h;
}

export function takeHandoff(roomId: string): Handoff | undefined {
  if (handoff?.roomId !== roomId) return undefined;
  const h = handoff;
  handoff = undefined;
  return h;
}

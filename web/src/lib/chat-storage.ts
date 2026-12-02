import { open, seal, type RoomKey } from "./chat-crypto";

// Everything the chat keeps in the browser goes through here, so Evacuate can wipe it all.
// All keys share one prefix; the room key K itself is never stored.

export const CHAT_STORAGE_PREFIX = "anondrop-chat:";

const roomPrefix = (roomId: string) => `${CHAT_STORAGE_PREFIX}${roomId}:`;
const adminKeyKey = (roomId: string) => `${roomPrefix(roomId)}admin`;
const sessionKey = (roomId: string) => `${roomPrefix(roomId)}session`;
const transcriptKey = (roomId: string) => `${roomPrefix(roomId)}saved`;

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

export function saveSessionToken(roomId: string, token: string) {
  sessionStorage.setItem(sessionKey(roomId), token);
}

export function loadSessionToken(roomId: string): string | null {
  return sessionStorage.getItem(sessionKey(roomId));
}

export type Entry =
  | { kind: "msg"; seat: string; name: string; text: string; ts: number; mine: boolean }
  | { kind: "system"; text: string; ts: number };

// The tab's own copy of the chat plus the user's name, so a reload can restore both.
export interface Transcript {
  name: string;
  entries: Entry[];
}

export const MAX_SAVED_ENTRIES = 500;

// abort is checked after encrypting, right before writing.
export async function saveTranscript(roomId: string, k: RoomKey, t: Transcript, abort?: () => boolean) {
  const sealed = await seal(k, { name: t.name, entries: t.entries.slice(-MAX_SAVED_ENTRIES) });
  if (abort?.()) return;
  sessionStorage.setItem(transcriptKey(roomId), sealed);
}

// Debounced saving of the tab's chat. cancel() drops a pending save; stop() also
// refuses every later one, so a save already scheduled (or encrypting) when
// Evacuate wipes storage can't write the chat back.
export function createTranscriptSaver(roomId: string, delayMs = 300) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0; // bumped by cancel/stop, so in-flight saves see they're stale
  let stopped = false;
  const cancel = () => {
    generation++;
    clearTimeout(timer);
  };
  return {
    schedule(k: RoomKey, t: Transcript) {
      if (stopped) return;
      cancel();
      const mine = generation;
      timer = setTimeout(() => void saveTranscript(roomId, k, t, () => stopped || mine !== generation), delayMs);
    },
    cancel,
    stop() {
      stopped = true;
      cancel();
    },
  };
}

export async function loadTranscript(roomId: string, k: RoomKey): Promise<Transcript | undefined> {
  const sealed = sessionStorage.getItem(transcriptKey(roomId));
  if (!sealed) return undefined;
  try {
    return await open<Transcript>(k, sealed);
  } catch {
    return undefined; // saved under an older key or tampered with
  }
}

export function deleteTranscript(roomId: string) {
  sessionStorage.removeItem(transcriptKey(roomId));
}

export function clearRoom(roomId: string) {
  const prefix = roomPrefix(roomId);
  const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i));
  for (const key of keys) if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
}

// Evacuate: wipe everything this site stored in the browser, not only chat keys,
// so it looks like the user was never here. Cloudflare's Turnstile cookies live
// on Cloudflare's domain and can't be reached from this page.
export function evacuateStorage() {
  handoff = undefined;
  for (const store of [globalThis.sessionStorage, globalThis.localStorage]) {
    try {
      store?.clear();
    } catch {
      // storage can be blocked; nothing to wipe then
    }
  }
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0].trim();
    if (!name) continue;
    for (const path of ["/", globalThis.location?.pathname ?? "/"]) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=${path}`;
    }
  }
}

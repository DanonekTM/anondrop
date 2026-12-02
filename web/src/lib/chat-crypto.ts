import { Buffer } from "buffer";

// Chat room crypto. The room key K never leaves the browser unwrapped; the server
// only sees wrap(K), sha256(joinToken), sha256(adminKey) and opaque ciphertexts.

const PBKDF2_ITERATIONS = 600_000;
const IV_LENGTH = 12;
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface RoomKey {
  raw: Uint8Array; // needed to wrap K for the server and for rekeying
  aes: CryptoKey;
  mac: CryptoKey;
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

async function hkdfBase(secret: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey", "deriveBits"]);
}

const hkdf = (info: string) => ({
  name: "HKDF",
  hash: "SHA-256",
  salt: new Uint8Array(0),
  info: enc.encode(info),
});

async function importRoomKey(raw: Uint8Array): Promise<RoomKey> {
  const base = await hkdfBase(raw);
  const aes = await crypto.subtle.deriveKey(hkdf("anondrop-chat-aes"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const mac = await crypto.subtle.deriveKey(hkdf("anondrop-chat-name"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return { raw, aes, mac };
}

export function generateRoomKey(): Promise<RoomKey> {
  return importRoomKey(crypto.getRandomValues(new Uint8Array(32)));
}

export function generateSalt(): string {
  return b64(crypto.getRandomValues(new Uint8Array(16)));
}

// One slow PBKDF2 run, then HKDF splits it into a key that wraps K and a token the
// server checks. The token can't be turned back into the wrap key.
export async function deriveFromPassword(password: string, salt: string): Promise<{ wrapKey: CryptoKey; joinToken: string }> {
  const pw = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: unb64(salt), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    pw,
    256,
  );
  const base = await hkdfBase(new Uint8Array(bits));
  const wrapKey = await crypto.subtle.deriveKey(hkdf("anondrop-chat-wrap"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const joinToken = b64(await crypto.subtle.deriveBits(hkdf("anondrop-chat-join"), base, 256));
  return { wrapKey, joinToken };
}

async function sealBytes(key: CryptoKey, data: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
  const out = new Uint8Array(IV_LENGTH + ct.length);
  out.set(iv);
  out.set(ct, IV_LENGTH);
  return b64(out);
}

async function openBytes(key: CryptoKey, sealed: string): Promise<Uint8Array> {
  const bytes = unb64(sealed);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, IV_LENGTH) }, key, bytes.slice(IV_LENGTH));
  return new Uint8Array(pt);
}

// `by` is the password-derived wrapKey, or the old K's aes key when rekeying.
export function wrapRoomKey(k: RoomKey, by: CryptoKey): Promise<string> {
  return sealBytes(by, k.raw);
}

export async function unwrapRoomKey(wrapped: string, by: CryptoKey): Promise<RoomKey> {
  return importRoomKey(await openBytes(by, wrapped));
}

// Message envelopes, encrypted names and the tab's saved message list.
export function seal(k: RoomKey, value: unknown): Promise<string> {
  return sealBytes(k.aes, enc.encode(JSON.stringify(value)));
}

export async function open<T = unknown>(k: RoomKey, sealed: string): Promise<T> {
  return JSON.parse(dec.decode(await openBytes(k.aes, sealed))) as T;
}

// Lets the server spot duplicate names without learning them.
export async function nameFingerprint(k: RoomKey, name: string): Promise<string> {
  return b64(await crypto.subtle.sign("HMAC", k.mac, enc.encode(name.trim().toLowerCase())));
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ADMIN_KEY_CHARS = 20; // 100 bits

export function formatAdminKey(body: string): string {
  return "ADM-" + body.match(/.{4}/g)!.join("-");
}

export function generateAdminKey(): string {
  // 256 is a multiple of 32, so masking a byte gives an unbiased char.
  const bytes = crypto.getRandomValues(new Uint8Array(ADMIN_KEY_CHARS));
  return formatAdminKey(Array.from(bytes, (b) => CROCKFORD[b & 31]).join(""));
}

// Returns the canonical ADM-XXXX-... form, or null if it can't be an admin key.
export function normalizeAdminKey(input: string): string | null {
  let s = input.toUpperCase().replace(/[\s-]/g, "");
  if (s.length === ADMIN_KEY_CHARS + 3 && s.startsWith("ADM")) s = s.slice(3);
  s = s.replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== ADMIN_KEY_CHARS || [...s].some((c) => !CROCKFORD.includes(c))) return null;
  return formatAdminKey(s);
}

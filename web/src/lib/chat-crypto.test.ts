import { describe, expect, it } from "@jest/globals";
import {
  deriveFromPassword,
  formatAdminKey,
  generateAdminKey,
  generateRoomKey,
  generateSalt,
  nameFingerprint,
  normalizeAdminKey,
  open,
  seal,
  unwrapRoomKey,
  wrapRoomKey,
} from "./chat-crypto";

const PASSWORD = "correct horse battery";

describe("chat-crypto: room key wrapping", () => {
  it("unwraps the same room key with the right password", async () => {
    const k = await generateRoomKey();
    const salt = generateSalt();
    const { wrapKey } = await deriveFromPassword(PASSWORD, salt);
    const wrapped = await wrapRoomKey(k, wrapKey);

    const again = await deriveFromPassword(PASSWORD, salt);
    const k2 = await unwrapRoomKey(wrapped, again.wrapKey);

    expect(await open(k2, await seal(k, "hi"))).toBe("hi");
  });

  it("throws on the wrong password", async () => {
    const k = await generateRoomKey();
    const salt = generateSalt();
    const wrapped = await wrapRoomKey(k, (await deriveFromPassword(PASSWORD, salt)).wrapKey);
    const wrong = await deriveFromPassword("wrong password!", salt);

    await expect(unwrapRoomKey(wrapped, wrong.wrapKey)).rejects.toThrow();
  });

  it("gives the same join token for the same password and salt, a different one otherwise", async () => {
    const salt = generateSalt();
    const a = await deriveFromPassword(PASSWORD, salt);
    const b = await deriveFromPassword(PASSWORD, salt);
    const c = await deriveFromPassword(PASSWORD, generateSalt());

    expect(a.joinToken).toBe(b.joinToken);
    expect(a.joinToken).not.toBe(c.joinToken);
  });

  it("join token cannot unwrap the room key", async () => {
    const k = await generateRoomKey();
    const { wrapKey, joinToken } = await deriveFromPassword(PASSWORD, generateSalt());
    const wrapped = await wrapRoomKey(k, wrapKey);
    const tokenKey = await crypto.subtle.importKey(
      "raw",
      Buffer.from(joinToken, "base64"),
      "AES-GCM",
      false,
      ["decrypt"],
    );

    await expect(unwrapRoomKey(wrapped, tokenKey)).rejects.toThrow();
  });

  it("wraps a new room key under the old one for rekeying", async () => {
    const k = await generateRoomKey();
    const k2 = await generateRoomKey();
    const wrapped = await wrapRoomKey(k2, k.aes);

    const got = await unwrapRoomKey(wrapped, k.aes);
    expect(await open(got, await seal(k2, "after kick"))).toBe("after kick");
    await expect(unwrapRoomKey(wrapped, (await generateRoomKey()).aes)).rejects.toThrow();
  });
});

describe("chat-crypto: seal/open", () => {
  it("round-trips JSON values like message envelopes and saved lists", async () => {
    const k = await generateRoomKey();
    const list = [{ text: "zażółć 🙂", ts: 1 }, { system: "You joined" }];

    expect(await open(k, await seal(k, list))).toEqual(list);
  });

  it("uses a fresh IV every time", async () => {
    const k = await generateRoomKey();
    expect(await seal(k, "same")).not.toBe(await seal(k, "same"));
  });

  it("throws on tampered ciphertext", async () => {
    const k = await generateRoomKey();
    const bytes = Buffer.from(await seal(k, "hello"), "base64");
    bytes[bytes.length - 1] ^= 1;

    await expect(open(k, bytes.toString("base64"))).rejects.toThrow();
  });

  it("throws under a different room key", async () => {
    const sealed = await seal(await generateRoomKey(), ["saved"]);
    await expect(open(await generateRoomKey(), sealed)).rejects.toThrow();
  });
});

describe("chat-crypto: name fingerprint", () => {
  it("matches regardless of case and surrounding spaces", async () => {
    const k = await generateRoomKey();
    expect(await nameFingerprint(k, "Sam")).toBe(await nameFingerprint(k, " sam "));
  });

  it("differs for other names and across room keys", async () => {
    const k = await generateRoomKey();
    const sam = await nameFingerprint(k, "Sam");

    expect(await nameFingerprint(k, "Sammy")).not.toBe(sam);
    expect(await nameFingerprint(await generateRoomKey(), "Sam")).not.toBe(sam);
  });
});

describe("chat-crypto: admin key", () => {
  it("formats as ADM- plus five groups of four Crockford base32 chars", () => {
    expect(generateAdminKey()).toMatch(/^ADM(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
  });

  it("is random", () => {
    expect(generateAdminKey()).not.toBe(generateAdminKey());
  });

  it("normalizes case, dashes, spaces and look-alike letters", () => {
    const key = generateAdminKey();
    const messy = " " + key.toLowerCase().replace(/-/g, " ") + " ";
    expect(normalizeAdminKey(messy)).toBe(key);
    expect(normalizeAdminKey("ADM-OOOO-IIII-LLLL-0000-1111")).toBe(
      formatAdminKey("00001111111100001111"),
    );
  });

  it("rejects wrong length or invalid characters", () => {
    expect(normalizeAdminKey("ADM-1234")).toBeNull();
    expect(normalizeAdminKey("ADM-UUUU-0000-0000-0000-0000")).toBeNull();
  });
});

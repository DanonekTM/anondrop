import { beforeEach, describe, expect, it } from "@jest/globals";
import {
  clearRoom,
  deleteTranscript,
  evacuateStorage,
  loadAdminKey,
  loadSessionToken,
  loadTranscript,
  MAX_SAVED_ENTRIES,
  saveAdminKey,
  saveSessionToken,
  saveTranscript,
  setHandoff,
  takeHandoff,
  type Entry,
} from "./chat-storage";
import { generateRoomKey } from "./chat-crypto";

class MemoryStorage {
  data = new Map<string, string>();
  get length() { return this.data.size; }
  key(i: number) { return [...this.data.keys()][i] ?? null; }
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, v: string) { this.data.set(k, String(v)); }
  removeItem(k: string) { this.data.delete(k); }
  clear() { this.data.clear(); }
}

beforeEach(() => {
  (globalThis as { sessionStorage?: unknown }).sessionStorage = new MemoryStorage();
});

describe("chat-storage", () => {
  it("keeps the admin key per room in sessionStorage", () => {
    saveAdminKey("ROOM1", "ADM-1111-1111-1111-1111-1111");
    expect(loadAdminKey("ROOM1")).toBe("ADM-1111-1111-1111-1111-1111");
    expect(loadAdminKey("ROOM2")).toBeNull();
  });

  it("hands the creator's password to the room page once, only for that room", () => {
    setHandoff({ roomId: "ROOM1", password: "pw-0123456789", name: "Ann" });
    expect(takeHandoff("OTHER")).toBeUndefined();
    expect(takeHandoff("ROOM1")).toEqual({ roomId: "ROOM1", password: "pw-0123456789", name: "Ann" });
    expect(takeHandoff("ROOM1")).toBeUndefined();
  });

  it("never writes the handoff to storage", () => {
    setHandoff({ roomId: "ROOM1", password: "pw-0123456789", name: "Ann" });
    expect(sessionStorage.length).toBe(0);
  });
});

describe("chat-storage: saved chat for reloads", () => {
  it("round-trips the transcript under K and stores only ciphertext", async () => {
    const k = await generateRoomKey();
    const entries: Entry[] = [{ kind: "msg", seat: "S1", name: "Sam", text: "secret words", ts: 1, mine: false }];
    await saveTranscript("ROOM1", k, { name: "Ann", entries });

    expect(await loadTranscript("ROOM1", k)).toEqual({ name: "Ann", entries });
    const raw = [...(sessionStorage as unknown as MemoryStorage).data.values()].join(" ");
    expect(raw).not.toContain("secret words");
    expect(raw).not.toContain("Ann");
  });

  it("returns undefined under a different key or when nothing is saved", async () => {
    const k = await generateRoomKey();
    await saveTranscript("ROOM1", k, { name: "Ann", entries: [] });

    expect(await loadTranscript("ROOM1", await generateRoomKey())).toBeUndefined();
    expect(await loadTranscript("ROOM2", k)).toBeUndefined();
  });

  it("keeps only the last 500 entries", async () => {
    const k = await generateRoomKey();
    const entries: Entry[] = Array.from({ length: MAX_SAVED_ENTRIES + 20 }, (_, i) => ({ kind: "system", text: `n${i}`, ts: i }));
    await saveTranscript("ROOM1", k, { name: "Ann", entries });

    const got = await loadTranscript("ROOM1", k);
    expect(got?.entries).toHaveLength(MAX_SAVED_ENTRIES);
    expect(got?.entries[0]).toEqual({ kind: "system", text: "n20", ts: 20 });
  });

  it("deleteTranscript drops only the saved chat", async () => {
    const k = await generateRoomKey();
    saveSessionToken("ROOM1", "tok");
    await saveTranscript("ROOM1", k, { name: "Ann", entries: [{ kind: "system", text: "x", ts: 1 }] });

    deleteTranscript("ROOM1");

    expect(await loadTranscript("ROOM1", k)).toBeUndefined();
    expect(loadSessionToken("ROOM1")).toBe("tok");
  });

  it("clearRoom removes everything for that room and nothing else", async () => {
    const k = await generateRoomKey();
    saveAdminKey("ROOM1", "ADM-1");
    saveSessionToken("ROOM1", "tok");
    await saveTranscript("ROOM1", k, { name: "Ann", entries: [] });
    saveSessionToken("ROOM2", "other");
    sessionStorage.setItem("unrelated", "x");

    clearRoom("ROOM1");

    expect(loadAdminKey("ROOM1")).toBeNull();
    expect(loadSessionToken("ROOM1")).toBeNull();
    expect(await loadTranscript("ROOM1", k)).toBeUndefined();
    expect(loadSessionToken("ROOM2")).toBe("other");
    expect(sessionStorage.getItem("unrelated")).toBe("x");
  });
});

describe("evacuateStorage", () => {
  it("empties sessionStorage, localStorage, cookies and the in-memory handoff", () => {
    const local = new MemoryStorage();
    const cookies = new Set(["theme=dark", "other=1"]);
    const doc = {
      get cookie() {
        return [...cookies].join("; ");
      },
      set cookie(v: string) {
        const [pair, ...attrs] = v.split(";");
        const name = pair.split("=")[0].trim();
        if (attrs.some((a) => a.trim().toLowerCase().startsWith("expires=thu, 01 jan 1970"))) {
          for (const c of cookies) if (c.startsWith(name + "=")) cookies.delete(c);
        }
      },
    };
    (globalThis as { localStorage?: unknown }).localStorage = local;
    (globalThis as { document?: unknown }).document = doc;
    saveSessionToken("ROOM1", "tok");
    sessionStorage.setItem("anything", "x");
    local.setItem("theme", "dark");
    setHandoff({ roomId: "ROOM1", password: "pw-0123456789", name: "Ann" });

    evacuateStorage();

    expect(sessionStorage.length).toBe(0);
    expect(local.length).toBe(0);
    expect(cookies.size).toBe(0);
    expect(takeHandoff("ROOM1")).toBeUndefined();
  });
});

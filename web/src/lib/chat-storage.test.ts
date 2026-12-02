import { beforeEach, describe, expect, it } from "@jest/globals";
import { loadAdminKey, saveAdminKey, setHandoff, takeHandoff } from "./chat-storage";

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

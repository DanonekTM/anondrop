import { beforeAll, describe, expect, it } from "@jest/globals";
import { ChatClient, ChatJoinError, type ChatEvent, type Socket } from "./chat-socket";
import {
  deriveFromPassword,
  generateRoomKey,
  generateSalt,
  nameFingerprint,
  open,
  seal,
  unwrapRoomKey,
  wrapRoomKey,
  type RoomKey,
} from "./chat-crypto";

const PASSWORD = "correct horse battery";
const ROOM = "ROOM1";

type Frame = Record<string, unknown> & { type: string };

// A small stand-in for the Go server: same frames, same close codes.
class FakeServer {
  sockets: FakeSocket[] = [];
  members: { seat: string; encName: string; nameHMAC: string; isAdmin: boolean; token: string }[] = [];
  received: Frame[] = [];
  lockouts = 0; // answer this many auth frames with 4429, like a room under a guessing attack
  constructor(public salt: string, public wrappedKey: string, public joinToken: string) {}

  make = (url: string): Socket => {
    const s = new FakeSocket(url, this);
    this.sockets.push(s);
    setTimeout(() => s.onopen?.({}), 0);
    return s;
  };

  get last() {
    return this.sockets[this.sockets.length - 1];
  }

  handle(s: FakeSocket, f: Frame) {
    this.received.push(f);
    if (f.type === "hello") {
      if (f.roomId !== ROOM) return s.serverClose(4404, "not found");
      return s.push({ type: "salt", salt: this.salt });
    }
    if (f.type === "auth") {
      if (this.lockouts > 0) {
        this.lockouts--;
        return s.serverClose(4429, "too many attempts");
      }
      if (f.joinToken !== this.joinToken) return s.serverClose(4404, "not found");
      return s.push({ type: "key", wrappedKey: this.wrappedKey });
    }
    if (f.type === "password") {
      [this.salt, this.wrappedKey, this.joinToken] = [f.salt as string, f.wrappedKey as string, f.joinToken as string];
      for (const sock of this.sockets) sock.push({ type: "password_changed" });
      return;
    }
    if (f.type === "join") {
      const held = this.members.find((m) => f.sessionToken && m.token === f.sessionToken);
      if (held) return this.welcome(s, held);
      if (!f.encName) return s.push({ type: "error", code: "name_required" });
      if (this.members.some((m) => m.nameHMAC === f.nameHMAC)) return s.push({ type: "error", code: "name_taken" });
      const m = {
        seat: `S${this.members.length + 1}`,
        encName: f.encName as string,
        nameHMAC: f.nameHMAC as string,
        isAdmin: Boolean(f.adminKey),
        token: `tok${this.members.length + 1}`,
      };
      this.members.push(m);
      return this.welcome(s, m);
    }
  }

  welcome(s: FakeSocket, m: FakeServer["members"][number]) {
    s.push({
      type: "welcome",
      seat: m.seat,
      sessionToken: m.token,
      isAdmin: m.isAdmin,
      members: this.members.map(({ seat, encName, isAdmin }) => ({ seat, encName, isAdmin })),
      idleTimeoutMs: 1_800_000,
      idleMs: 1_700_000,
      lifetimeMs: 40_000_000,
    });
  }
}

class FakeSocket implements Socket {
  onopen: Socket["onopen"] = null;
  onmessage: Socket["onmessage"] = null;
  onclose: Socket["onclose"] = null;
  onerror: Socket["onerror"] = null;
  closed = false;
  constructor(public url: string, private server: FakeServer) {}

  send(data: string) {
    if (this.closed) throw new Error("send on closed socket");
    const f = JSON.parse(data) as Frame;
    setTimeout(() => this.server.handle(this, f), 0);
  }
  close(code = 1000) {
    this.serverClose(code, "");
  }
  push(f: Frame) {
    setTimeout(() => !this.closed && this.onmessage?.({ data: JSON.stringify(f) }), 0);
  }
  serverClose(code: number, reason: string) {
    setTimeout(() => {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.({ code, reason });
    }, 0);
  }
}

let k: RoomKey;
let salt: string;
let joinToken: string;
let wrappedKey: string;

beforeAll(async () => {
  k = await generateRoomKey();
  salt = generateSalt();
  const d = await deriveFromPassword(PASSWORD, salt);
  joinToken = d.joinToken;
  wrappedKey = await wrapRoomKey(k, d.wrapKey);
});

function setup() {
  const server = new FakeServer(salt, wrappedKey, joinToken);
  const events: ChatEvent[] = [];
  const client = new ChatClient(ROOM, (e) => events.push(e), {
    url: "ws://test/api/chat/ws",
    makeSocket: server.make,
    retryDelayMs: () => 1,
  });
  return { server, events, client };
}

async function addMember(server: FakeServer, name: string, isAdmin = false) {
  server.members.push({
    seat: `S${server.members.length + 1}`,
    encName: await seal(k, name),
    nameHMAC: await nameFingerprint(k, name),
    isAdmin,
    token: `pre${server.members.length + 1}`,
  });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

describe("ChatClient join", () => {
  it("joins, unwraps K and decrypts the member list", async () => {
    const { server, client } = setup();
    await addMember(server, "Ann", true);

    const w = await client.join({ password: PASSWORD, name: "Sam" });

    expect(w.seat).toBe("S2");
    expect(w.isAdmin).toBe(false);
    expect(w).toMatchObject({ idleTimeoutMs: 1_800_000, idleMs: 1_700_000, lifetimeMs: 40_000_000 });
    expect(w.members).toEqual([
      { seat: "S1", name: "Ann", isAdmin: true },
      { seat: "S2", name: "Sam", isAdmin: false },
    ]);
  });

  it("never sends the password or the name in plaintext", async () => {
    const { server, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    const wire = JSON.stringify(server.received);
    expect(wire).not.toContain(PASSWORD);
    expect(wire).not.toContain("Sam");
  });

  it("reports a wrong password", async () => {
    const { client } = setup();
    await expect(client.join({ password: "wrong password", name: "Sam" })).rejects.toEqual(new ChatJoinError("wrong_password"));
  });

  it("reports an unknown room", async () => {
    const server = new FakeServer(salt, wrappedKey, joinToken);
    const client = new ChatClient("GONE", () => {}, { url: "ws://x", makeSocket: server.make });
    await expect(client.join({ password: PASSWORD, name: "Sam" })).rejects.toEqual(new ChatJoinError("not_found"));
  });

  it("reports a taken name, case-insensitively, and closes the socket", async () => {
    const { server, client } = setup();
    await addMember(server, "Sam");

    await expect(client.join({ password: PASSWORD, name: " sam " })).rejects.toEqual(new ChatJoinError("name_taken"));
    await until(() => server.last.closed);
  });

  it("re-sends its name under the current key when reclaiming a seat", async () => {
    const { server, client } = setup();
    await addMember(server, "Sam");

    await client.join({ password: PASSWORD, sessionToken: "pre1", name: "Sam" });

    const join = server.received.find((f) => f.type === "join")!;
    expect(join.sessionToken).toBe("pre1");
    expect(await open(k, join.encName as string)).toBe("Sam");
  });

  it("after a reload, takes the name from the saved chat once K is known", async () => {
    const { server, client } = setup();
    let gotKey: RoomKey | undefined;

    await client.join({
      password: PASSWORD,
      savedName: async (key) => {
        gotKey = key;
        return "Sam";
      },
    });

    expect(gotKey).toBeDefined();
    expect(await open(k, server.members[0].encName)).toBe("Sam");
  });
});

describe("ChatClient live", () => {
  it("sends messages sealed and decrypts incoming ones", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    await client.send("hello there");
    await until(() => server.received.some((f) => f.type === "msg"));
    const sent = server.received.find((f) => f.type === "msg")!;
    expect(JSON.stringify(sent)).not.toContain("hello there");
    expect(await open(k, sent.data as string)).toMatchObject({ text: "hello there" });

    server.last.push({ type: "msg", seat: "S9", data: await seal(k, { text: "hi Sam", ts: 5 }) });
    await until(() => events.some((e) => e.type === "msg"));
    expect(events.find((e) => e.type === "msg")).toEqual({ type: "msg", seat: "S9", text: "hi Sam", ts: 5 });
  });

  it("decrypts joined names and passes left events", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.last.push({ type: "joined", seat: "S7", encName: await seal(k, "Bob") });
    server.last.push({ type: "left", seat: "S7" });
    await until(() => events.some((e) => e.type === "left"));

    expect(events).toContainEqual({ type: "joined", member: { seat: "S7", name: "Bob", isAdmin: false } });
    expect(events).toContainEqual({ type: "left", seat: "S7" });
  });

  it("keeps server order even when frames arrive back to back", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    const encName = await seal(k, "Bob");
    const s = server.last;
    setTimeout(() => {
      s.onmessage?.({ data: JSON.stringify({ type: "joined", seat: "S7", encName }) });
      s.onmessage?.({ data: JSON.stringify({ type: "left", seat: "S7" }) });
    }, 0);
    await until(() => events.some((e) => e.type === "left"));

    expect(events.map((e) => e.type)).toEqual(["joined", "left"]);
  });

  it("passes cleared events and sends clear requests", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Ann", adminKey: "ADM-X" });

    client.clear();
    server.last.push({ type: "cleared" });
    await until(() => events.some((e) => e.type === "cleared"));
    expect(server.received.some((f) => f.type === "clear")).toBe(true);
  });

  it("ends with the server's reason when the room is destroyed", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.last.push({ type: "destroyed", reason: "idle" });
    server.last.serverClose(4000, "idle");
    await until(() => events.some((e) => e.type === "ended"));

    expect(events).toContainEqual({ type: "ended", reason: "idle" });
    expect(server.sockets).toHaveLength(1);
  });

  it("reconnects silently with its session token after a drop", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.last.serverClose(1006, "");
    await until(() => events.some((e) => e.type === "resumed"));

    const joins = server.received.filter((f) => f.type === "join");
    expect(joins[1].sessionToken).toBe("tok1");
    expect(events).toContainEqual({ type: "status", status: "reconnecting" });
    expect(events[events.length - 1]).toEqual({ type: "status", status: "online" });
    expect(server.members).toHaveLength(1);
  });

  it("close() during the handshake aborts the join", async () => {
    const { server, client } = setup();
    const joining = client.join({ password: PASSWORD, name: "Sam" });
    client.close();

    await expect(joining).rejects.toEqual(new ChatJoinError("network"));
    expect(server.members).toHaveLength(0);
  });

  it("reconnects when the server drops it for being too slow (4002)", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.last.serverClose(4002, "too slow");
    await until(() => events.some((e) => e.type === "resumed" || e.type === "ended"));
    expect(events.some((e) => e.type === "resumed")).toBe(true);
  });

  it("keeps retrying a reconnect while the room refuses joins for too many attempts", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.lockouts = 2;
    server.last.serverClose(1006, "");
    await until(() => events.some((e) => e.type === "resumed" || e.type === "ended"));

    expect(events.some((e) => e.type === "ended")).toBe(false);
    expect(events).toContainEqual({ type: "status", status: "online" });
  });

  it("does not reconnect after close()", async () => {
    const { server, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    client.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(server.sockets).toHaveLength(1);
  });
});

describe("ChatClient password change", () => {
  const NEW = "a brand new password";

  it("rewraps K under the new password without sending it", async () => {
    const { server, client } = setup();
    await client.join({ password: PASSWORD, name: "Ann", adminKey: "ADM-X" });

    await client.changePassword(NEW);
    await until(() => server.received.some((f) => f.type === "password"));

    const f = server.received.find((f) => f.type === "password")!;
    expect(JSON.stringify(f)).not.toContain(NEW);
    const d = await deriveFromPassword(NEW, f.salt as string);
    expect(f.joinToken).toBe(d.joinToken);
    const k2 = await unwrapRoomKey(f.wrappedKey as string, d.wrapKey);
    expect(await open(k2, await seal(k, "same K"))).toBe("same K");
  });

  it("tells members, and the admin's own reconnect uses the new token", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Ann", adminKey: "ADM-X" });

    await client.changePassword(NEW);
    await until(() => events.some((e) => e.type === "password_changed"));
    server.last.serverClose(1006, "");
    await until(() => events.some((e) => e.type === "resumed"));
  });

  it("a member who drops after a change is sent back to enter the new password", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    const d = await deriveFromPassword(NEW, salt);
    [server.joinToken, server.wrappedKey] = [d.joinToken, await wrapRoomKey(k, d.wrapKey)];
    server.last.serverClose(1006, "");
    await until(() => events.some((e) => e.type === "ended"));

    expect(events).toContainEqual({ type: "ended", reason: "password_changed" });
  });
});

describe("ChatClient kick", () => {
  const NEW = "password after the kick";

  it("admin: rotates to K2, locks K2 under K and the new password, and seals later messages under K2", async () => {
    const { server, client } = setup();
    await client.join({ password: PASSWORD, name: "Ann", adminKey: "ADM-X" });

    await client.kick("S9", NEW);
    await until(() => server.received.some((f) => f.type === "kick"));
    const f = server.received.find((f) => f.type === "kick")!;
    expect(f.seat).toBe("S9");
    expect(JSON.stringify(f)).not.toContain(NEW);

    const k2 = await unwrapRoomKey(f.data as string, k.aes);
    const d = await deriveFromPassword(NEW, f.salt as string);
    expect(f.joinToken).toBe(d.joinToken);
    const viaPassword = await unwrapRoomKey(f.wrappedKey as string, d.wrapKey);
    expect(await open(viaPassword, await seal(k2, "same"))).toBe("same");

    await until(() => server.received.some((f) => f.type === "rename"));
    const rename = server.received.find((f) => f.type === "rename")!;
    expect(await open(k2, rename.encName as string)).toBe("Ann");

    await client.send("only for those who stayed");
    await until(() => server.received.some((f) => f.type === "msg"));
    const msg = server.received.find((f) => f.type === "msg")!;
    await expect(open(k, msg.data as string)).rejects.toThrow();
    expect(await open(k2, msg.data as string)).toMatchObject({ text: "only for those who stayed" });
  });

  it("member: switches to K2, re-sends its name under K2, and still reads stragglers under K", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });
    const k2 = await generateRoomKey();

    server.last.push({ type: "kicked", seat: "S9", data: await wrapRoomKey(k2, k.aes) });
    await until(() => events.some((e) => e.type === "kicked"));
    expect(events).toContainEqual({ type: "kicked", seat: "S9" });

    await until(() => server.received.some((f) => f.type === "rename"));
    const rename = server.received.find((f) => f.type === "rename")!;
    expect(await open(k2, rename.encName as string)).toBe("Sam");
    expect(rename.nameHMAC).toBe(await nameFingerprint(k2, "Sam"));
    expect(client.key).toBeDefined();
    expect(await open(client.key!, await seal(k2, "x"))).toBe("x");

    server.last.push({ type: "msg", seat: "S1", data: await seal(k, { text: "sent just before", ts: 1 }) });
    server.last.push({ type: "msg", seat: "S1", data: await seal(k2, { text: "sent after", ts: 2 }) });
    await until(() => events.filter((e) => e.type === "msg").length === 2);
  });

  it("kicked member: ends with 'kicked'", async () => {
    const { server, events, client } = setup();
    await client.join({ password: PASSWORD, name: "Sam" });

    server.last.push({ type: "removed" });
    server.last.serverClose(4001, "left");
    await until(() => events.some((e) => e.type === "ended"));

    expect(events).toContainEqual({ type: "ended", reason: "kicked" });
  });
});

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

// Client for /api/chat/ws. Protocol (see internal/api/handlers/chat_handler.go):
//   hello{roomId} → salt;  auth{joinToken} → key{wrappedKey};  join{...} → welcome | error
// Everything that leaves this file is ciphertext; K stays in memory only.

export interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

export interface Member {
  seat: string;
  name: string;
  isAdmin: boolean;
}

export interface Welcome {
  seat: string;
  isAdmin: boolean;
  sessionToken: string;
  members: Member[];
  // Durations, not timestamps, so a wrong device clock doesn't matter.
  idleTimeoutMs: number; // any message resets the idle clock to this
  idleMs: number;
  lifetimeMs: number;
}

export type EndReason =
  | "idle"
  | "lifetime"
  | "deleted"
  | "left"
  | "kicked"
  | "not_found"
  | "password_changed"
  | "network";

export type ChatEvent =
  | { type: "joined"; member: Member }
  | { type: "left"; seat: string }
  | { type: "msg"; seat: string; text: string; ts: number }
  | { type: "cleared" }
  | { type: "password_changed" }
  | { type: "kicked"; seat: string }
  | { type: "error"; code: string }
  | { type: "status"; status: "reconnecting" | "online" }
  | { type: "resumed"; welcome: Welcome }
  | { type: "ended"; reason: EndReason };

export type ChatJoinErrorCode =
  | "not_found"
  | "wrong_password"
  | "name_taken"
  | "name_required"
  | "bad_admin_key"
  | "full"
  | "rate_limited"
  | "network";

export class ChatJoinError extends Error {
  constructor(public code: ChatJoinErrorCode) {
    super(code);
  }
}

export interface JoinOptions {
  password: string;
  name?: string;
  adminKey?: string;
  sessionToken?: string;
  // After a reload the name lives in the saved chat, which only opens once K is known.
  savedName?: (k: RoomKey) => Promise<string | undefined>;
}

type Frame = { type: string } & Record<string, unknown>;

const RETRY_LIMIT = 15; // with the default delays, about 2 minutes: the seat hold

function closeToError(code: number, notFound: ChatJoinErrorCode): ChatJoinError {
  if (code === 4404) return new ChatJoinError(notFound);
  if (code === 4409) return new ChatJoinError("full");
  if (code === 4429) return new ChatJoinError("rate_limited");
  return new ChatJoinError("network");
}

// One socket with a read queue, so the handshake can await frames in order.
class Link {
  private queue: Frame[] = [];
  private waiter?: { resolve: (f: Frame) => void; reject: (e: number) => void };
  private closedCode?: number;
  private onFrame?: (f: Frame) => void;
  private onClose?: (code: number) => void;
  readonly opened: Promise<void>;

  constructor(readonly ws: Socket) {
    this.opened = new Promise((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => {}; // a close event always follows
      ws.onclose = (e) => {
        reject(e.code);
        this.closedCode = e.code;
        const w = this.waiter;
        this.waiter = undefined;
        w?.reject(e.code);
        this.onClose?.(e.code);
      };
    });
    this.opened.catch(() => {});
    ws.onmessage = (e) => {
      let f: Frame;
      try {
        f = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (this.onFrame) this.onFrame(f);
      else if (this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        w.resolve(f);
      } else this.queue.push(f);
    };
  }

  next(): Promise<Frame> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closedCode !== undefined) return Promise.reject(this.closedCode);
    return new Promise((resolve, reject) => (this.waiter = { resolve, reject }));
  }

  send(f: Frame) {
    this.ws.send(JSON.stringify(f));
  }

  goLive(onFrame: (f: Frame) => void, onClose: (code: number) => void) {
    this.onFrame = onFrame;
    this.onClose = onClose;
    for (const f of this.queue.splice(0)) onFrame(f);
    if (this.closedCode !== undefined) onClose(this.closedCode);
  }
}

export class ChatClient {
  key?: RoomKey;
  private oldKey?: RoomKey; // the key before the last kick, for messages already in flight
  private link?: Link;
  private pending?: Link; // handshake in progress, so close() can abort it
  private joinToken?: string;
  private derived?: { password: string; salt: string; wrapKey: CryptoKey; joinToken: string };
  private sessionToken?: string;
  private adminKey?: string;
  private name?: string;
  private endReason?: EndReason;
  private stopped = false;
  // Decrypting is async; chaining keeps events in the order the server sent them.
  private inbox: Promise<void> = Promise.resolve();
  private makeSocket: (url: string) => Socket;
  private retryDelayMs: (attempt: number) => number;

  constructor(
    private roomId: string,
    private emit: (e: ChatEvent) => void,
    opts: { url: string; makeSocket?: (url: string) => Socket; retryDelayMs?: (attempt: number) => number },
  ) {
    this.makeSocket = () => (opts.makeSocket ?? ((u) => new WebSocket(u) as unknown as Socket))(opts.url);
    this.retryDelayMs = opts.retryDelayMs ?? ((a) => Math.min(1000 * 2 ** a, 10_000));
  }

  async join(opts: JoinOptions): Promise<Welcome> {
    this.stopped = false;
    this.adminKey = opts.adminKey || undefined;
    this.sessionToken = opts.sessionToken || undefined;
    return this.handshake(opts.password, opts.name, opts.savedName);
  }

  private async handshake(password?: string, name?: string, savedName?: JoinOptions["savedName"]): Promise<Welcome> {
    const link = new Link(this.makeSocket(""));
    this.pending = link;
    const read = async (want: string, notFound: ChatJoinErrorCode) => {
      const f = await link.next().catch((code: number) => {
        throw closeToError(code, notFound);
      });
      if (f.type === "error") {
        link.ws.close(1000);
        throw new ChatJoinError(f.code as ChatJoinErrorCode);
      }
      if (f.type !== want) throw new ChatJoinError("network");
      return f;
    };

    try {
      await link.opened;
    } catch {
      throw new ChatJoinError("network");
    }
    link.send({ type: "hello", roomId: this.roomId });
    const { salt } = (await read("salt", "not_found")) as Frame & { salt: string };

    if (password !== undefined) {
      // Cache PBKDF2 so retrying with another name doesn't redo the slow part.
      if (this.derived?.password !== password || this.derived.salt !== salt) {
        this.derived = { password, salt, ...(await deriveFromPassword(password, salt)) };
      }
      this.joinToken = this.derived.joinToken;
    }
    link.send({ type: "auth", joinToken: this.joinToken });
    const { wrappedKey } = (await read("key", "wrong_password")) as Frame & { wrappedKey: string };
    if (password !== undefined) {
      try {
        this.key = await unwrapRoomKey(wrappedKey, this.derived!.wrapKey);
      } catch {
        throw new ChatJoinError("wrong_password");
      }
    }
    const k = this.key!;

    name = name ?? this.name ?? (await savedName?.(k));
    const join: Frame = { type: "join", sessionToken: this.sessionToken, adminKey: this.adminKey };
    if (name?.trim()) {
      join.encName = await seal(k, name.trim());
      join.nameHMAC = await nameFingerprint(k, name);
    }
    link.send(join);
    const w = (await read("welcome", "not_found")) as Frame & Omit<Welcome, "members"> & {
      members: { seat: string; encName: string; isAdmin: boolean }[];
    };

    this.name = name?.trim();
    this.sessionToken = w.sessionToken;
    this.link = link;
    const members = await Promise.all(w.members.map((m) => this.member(m.seat, m.encName, m.isAdmin)));
    link.goLive(
      (f) => (this.inbox = this.inbox.then(() => this.onFrame(f))),
      (code) => (this.inbox = this.inbox.then(() => this.onClose(link, code))),
    );
    return {
      seat: w.seat,
      isAdmin: w.isAdmin,
      sessionToken: w.sessionToken,
      members,
      idleTimeoutMs: w.idleTimeoutMs,
      idleMs: w.idleMs,
      lifetimeMs: w.lifetimeMs,
    };
  }

  // Opens with the current key, falling back to the one before the last kick.
  private async openAny<T>(sealed: string): Promise<T> {
    try {
      return await open<T>(this.key!, sealed);
    } catch (e) {
      if (!this.oldKey) throw e;
      return open<T>(this.oldKey, sealed);
    }
  }

  private async member(seat: string, encName: string, isAdmin: boolean): Promise<Member> {
    const name = await this.openAny<string>(encName).catch(() => "Unknown");
    return { seat, name, isAdmin };
  }

  private async onFrame(f: Frame) {
    switch (f.type) {
      case "joined":
        this.emit({ type: "joined", member: await this.member(f.seat as string, f.encName as string, false) });
        break;
      case "left":
        this.emit({ type: "left", seat: f.seat as string });
        break;
      case "msg":
        try {
          const m = await this.openAny<{ text: string; ts: number }>(f.data as string);
          this.emit({ type: "msg", seat: f.seat as string, text: m.text, ts: m.ts });
        } catch {
          // not decryptable under our key: drop it
        }
        break;
      case "cleared":
        this.emit({ type: "cleared" });
        break;
      case "password_changed":
        this.emit({ type: "password_changed" });
        break;
      case "kicked":
        await this.adoptRekey(f.data as string);
        this.emit({ type: "kicked", seat: f.seat as string });
        break;
      case "removed":
        this.endReason = "kicked";
        break;
      case "destroyed":
        this.endReason = f.reason as EndReason;
        break;
      case "error":
        this.emit({ type: "error", code: f.code as string });
        break;
    }
  }

  private onClose(link: Link, code: number) {
    if (link !== this.link) return;
    this.link = undefined;
    if (this.stopped) return;
    if (code === 4000) this.emit({ type: "ended", reason: this.endReason ?? "deleted" });
    else if (code === 4001) this.emit({ type: "ended", reason: this.endReason === "kicked" ? "kicked" : "left" });
    else if (code === 4404) this.emit({ type: "ended", reason: "not_found" });
    else void this.reconnect();
  }

  private async reconnect() {
    this.emit({ type: "status", status: "reconnecting" });
    for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) {
      await new Promise((r) => setTimeout(r, this.retryDelayMs(attempt)));
      if (this.stopped) return;
      try {
        const welcome = await this.handshake();
        this.emit({ type: "resumed", welcome });
        this.emit({ type: "status", status: "online" });
        return;
      } catch (e) {
        // "Too many attempts" may be someone else guessing the password: keep retrying.
        if (e instanceof ChatJoinError && e.code !== "network" && e.code !== "rate_limited") {
          // Reconnects prove the password via the cached join token; after a change it's stale.
          this.emit({ type: "ended", reason: e.code === "wrong_password" ? "password_changed" : "not_found" });
          return;
        }
      }
    }
    this.emit({ type: "ended", reason: "network" });
  }

  async send(text: string) {
    if (!this.link || !this.key) throw new Error("not connected");
    this.link.send({ type: "msg", data: await seal(this.key, { text, ts: Date.now() }) });
  }

  // Admin only: same K, new password. Members stay connected.
  async changePassword(password: string) {
    if (!this.link || !this.key) throw new Error("not connected");
    const salt = generateSalt();
    const d = await deriveFromPassword(password, salt);
    const wrappedKey = await wrapRoomKey(this.key, d.wrapKey);
    this.link.send({ type: "password", salt, wrappedKey, joinToken: d.joinToken });
    this.derived = { password, salt, ...d };
    this.joinToken = d.joinToken; // so the admin's own reconnects keep working
  }

  // Admin only: removes a member and rotates to a new key K2 under a new password.
  // K2 goes to the others locked under the current K; the server drops the
  // kicked seat before passing it on.
  async kick(seat: string, password: string) {
    if (!this.link || !this.key) throw new Error("not connected");
    const k2 = await generateRoomKey();
    const salt = generateSalt();
    const d = await deriveFromPassword(password, salt);
    this.link.send({
      type: "kick",
      seat,
      data: await wrapRoomKey(k2, this.key.aes),
      salt,
      wrappedKey: await wrapRoomKey(k2, d.wrapKey),
      joinToken: d.joinToken,
    });
    this.oldKey = this.key;
    this.key = k2;
    this.derived = { password, salt, ...d };
    this.joinToken = d.joinToken;
    await this.sendName(k2);
  }

  // Re-send our name under a new key so people who join later can read it.
  private async sendName(k: RoomKey) {
    if (this.name) {
      this.link?.send({ type: "rename", encName: await seal(k, this.name), nameHMAC: await nameFingerprint(k, this.name) });
    }
  }

  // Members: switch to the K2 the admin sent after a kick, and re-send our name under it.
  private async adoptRekey(wrapped: string) {
    let k2: RoomKey;
    try {
      k2 = await unwrapRoomKey(wrapped, this.key!.aes);
    } catch {
      return; // the admin already switched when it sent the kick
    }
    this.oldKey = this.key;
    this.key = k2;
    await this.sendName(k2);
  }

  // Admin only: tells everyone else to drop their messages.
  clear() {
    this.link?.send({ type: "clear" });
  }

  // Explicit Leave: frees the seat, or deletes the room for the admin.
  leave() {
    this.link?.send({ type: "leave" });
    this.close();
  }

  close() {
    this.stopped = true;
    this.pending?.ws.close(1000);
    this.link?.ws.close(1000);
    this.link = undefined;
  }
}

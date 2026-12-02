"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Eye, EyeOff, Send, X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InfoTip } from "@/components/info-tip";
import { CHAT_NAME_MAX, CHAT_PASSWORD_MIN, PASSWORD_TIP } from "@/components/create-chat";
import { chatSocketUrl } from "@/lib/api";
import { cn, formatTimeLeft } from "@/lib/utils";
import { normalizeAdminKey } from "@/lib/chat-crypto";
import {
  ChatClient,
  ChatJoinError,
  type ChatEvent,
  type ChatJoinErrorCode,
  type EndReason,
  type Member,
  type Welcome,
} from "@/lib/chat-socket";
import {
  clearRoom,
  deleteTranscript,
  evacuateStorage,
  loadAdminKey,
  loadSessionToken,
  loadTranscript,
  saveAdminKey,
  saveSessionToken,
  saveTranscript,
  takeHandoff,
  type Entry,
  type Handoff,
  type Transcript,
} from "@/lib/chat-storage";

const MAX_TEXT = 4000;
const MAX_MEMBERS = 5;

const JOIN_ERRORS: Record<ChatJoinErrorCode, string> = {
  not_found: "This room doesn't exist or has been deleted.",
  wrong_password: "Wrong password.",
  name_taken: "That name is taken. Pick another one.",
  name_required: "Enter your name.",
  bad_admin_key: "Wrong admin key.",
  full: "The room is full (5 people).",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  network: "Couldn't connect. Check your connection and try again.",
};

const END_TEXT: Record<EndReason, string> = {
  idle: "The room was deleted because no one wrote anything for a while.",
  lifetime: "The room reached its maximum lifetime and was deleted.",
  deleted: "The admin deleted the room.",
  left: "You left the room, or it was opened in another tab.",
  not_found: "This room doesn't exist anymore.",
  password_changed: "The room password changed. Ask the admin for the new one.",
  kicked: "The admin removed you from the room.",
  network: "Lost the connection to the room.",
};

// New password + confirm, shared by Change password and Kick.
function NewPasswordForm({ submitLabel, onSubmit, onCancel }: {
  submitLabel: string;
  onSubmit: (password: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < CHAT_PASSWORD_MIN) return setError(`Use at least ${CHAT_PASSWORD_MIN} characters`);
    if (password !== confirm) return setError("Passwords don't match");
    setBusy(true);
    setError("");
    try {
      await onSubmit(password);
    } catch {
      setError("Not connected. Try again in a moment.");
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="new-password">New password</Label>
        <Input
          id="new-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={`At least ${CHAT_PASSWORD_MIN} characters`}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="new-password-confirm">Confirm new password</Label>
        <Input
          id="new-password-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={busy}>
          {busy ? "Working..." : submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

type Phase =
  | { kind: "join" }
  | { kind: "connecting" }
  | { kind: "chat" }
  | { kind: "ended"; text: string };

export function ChatRoom({ roomId }: { roomId: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "join" });
  // ChatRoom only renders in the browser (the room ID comes from the URL fragment).
  const [hasSession, setHasSession] = useState(() => Boolean(loadSessionToken(roomId)));
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [adminKeyInput, setAdminKeyInput] = useState("");
  const [joinError, setJoinError] = useState("");

  const [me, setMe] = useState<{ seat: string; isAdmin: boolean; name: string }>();
  const [members, setMembers] = useState<Member[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [text, setText] = useState("");
  const [confirming, setConfirming] = useState<"leave" | "clear">();
  const [pwDialog, setPwDialog] = useState(false);
  const [kickTarget, setKickTarget] = useState<Member>();
  // Deadlines in this device's clock, built from the durations the server sends.
  const [clock, setClock] = useState<{ idleAt: number; endAt: number; idleTimeoutMs: number }>();
  const [now, setNow] = useState(() => Date.now());
  const clockRef = useRef(clock);
  clockRef.current = clock;

  const clientRef = useRef<ChatClient | undefined>(undefined);
  const membersRef = useRef<Member[]>([]);
  const handoffRef = useRef<Handoff | undefined>(undefined);
  const bottomRef = useRef<HTMLDivElement>(null);
  membersRef.current = members;

  const nameOf = (seat: string) => membersRef.current.find((m) => m.seat === seat)?.name ?? "Someone";
  const system = (text: string): Entry => ({ kind: "system", text, ts: Date.now() });
  const startClock = (w: Welcome) =>
    setClock({ idleAt: Date.now() + w.idleMs, endAt: Date.now() + w.lifetimeMs, idleTimeoutMs: w.idleTimeoutMs });
  const activity = () => setClock((c) => c && { ...c, idleAt: Date.now() + c.idleTimeoutMs });

  const end = useCallback(
    (text: string) => {
      clientRef.current?.close();
      clientRef.current = undefined;
      clearRoom(roomId);
      setEntries([]); // drop decrypted messages from memory
      setMembers([]);
      setMe(undefined);
      setPhase({ kind: "ended", text });
    },
    [roomId],
  );

  const onEvent = useCallback(
    (e: ChatEvent) => {
      switch (e.type) {
        case "joined":
          setMembers((ms) => [...ms.filter((m) => m.seat !== e.member.seat), e.member]);
          setEntries((es) => [...es, system(`${e.member.name} joined`)]);
          break;
        case "left":
          setEntries((es) => [...es, system(`${nameOf(e.seat)} left`)]);
          setMembers((ms) => ms.filter((m) => m.seat !== e.seat));
          break;
        case "msg":
          setEntries((es) => [...es, { kind: "msg", seat: e.seat, name: nameOf(e.seat), text: e.text, ts: e.ts, mine: false }]);
          activity();
          break;
        case "cleared":
          deleteTranscript(roomId); // at once, so a reload right now can't bring the messages back
          setEntries([system("Chat cleared by admin")]);
          break;
        case "password_changed":
          setEntries((es) => [...es, system("The room password was changed")]);
          break;
        case "kicked":
          // The client has already switched to the new key, so the next save re-encrypts the chat under it.
          setEntries((es) => [...es, system(`${nameOf(e.seat)} was removed`)]);
          setMembers((ms) => ms.filter((m) => m.seat !== e.seat));
          break;
        case "error":
          if (e.code === "too_long") toast.error(`Messages can be at most ${MAX_TEXT} characters.`);
          if (e.code === "too_fast") toast.error("You're sending messages too fast. Some weren't delivered.");
          break;
        case "status":
          setReconnecting(e.status === "reconnecting");
          break;
        case "resumed":
          startClock(e.welcome);
          setMembers(e.welcome.members);
          setMe((m) => m && { ...m, isAdmin: e.welcome.isAdmin });
          break;
        case "ended":
          if (e.reason === "password_changed") {
            // Not the end: the seat is held, and the new password brings back seat and saved chat.
            clientRef.current?.close();
            clientRef.current = undefined;
            setEntries([]);
            setMembers([]);
            setMe(undefined);
            setReconnecting(false);
            setHasSession(true);
            setJoinError(END_TEXT.password_changed);
            setPhase({ kind: "join" });
          } else if (e.reason === "idle" && clockRef.current) {
            const minutes = Math.round(clockRef.current.idleTimeoutMs / 60_000);
            end(`The room was deleted after ${minutes} minutes without messages.`);
          } else end(END_TEXT[e.reason]);
          break;
      }
    },
    [end, roomId], // nameOf reads a ref, so this never goes stale
  );

  const join = useCallback(
    async (opts: { password: string; name?: string; adminKey?: string }) => {
      setJoinError("");
      setPhase({ kind: "connecting" });
      clientRef.current?.close();
      const client = new ChatClient(roomId, onEvent, { url: chatSocketUrl() });
      clientRef.current = client;

      let saved: Transcript | undefined;
      try {
        const w = await client.join({
          password: opts.password,
          name: opts.name,
          adminKey: opts.adminKey ?? loadAdminKey(roomId) ?? undefined,
          sessionToken: loadSessionToken(roomId) ?? undefined,
          savedName: async (k) => (saved = await loadTranscript(roomId, k))?.name,
        });
        if (clientRef.current !== client) return;
        if (!saved) saved = await loadTranscript(roomId, client.key!);

        saveSessionToken(roomId, w.sessionToken);
        if (opts.adminKey && w.isAdmin) saveAdminKey(roomId, opts.adminKey);
        const myName = w.members.find((m) => m.seat === w.seat)?.name ?? opts.name ?? "";
        setMe({ seat: w.seat, isAdmin: w.isAdmin, name: myName });
        startClock(w);
        setMembers(w.members);
        // A reload brings back this tab's own copy; a fresh join starts empty.
        setEntries(saved?.entries.length ? saved.entries : [system("You joined")]);
        setPassword("");
        setAdminKeyInput("");
        setPhase({ kind: "chat" });
      } catch (err) {
        if (clientRef.current !== client) return;
        clientRef.current = undefined;
        const code = err instanceof ChatJoinError ? err.code : "network";
        if (code === "not_found") clearRoom(roomId);
        if (code === "name_required") setHasSession(false);
        setJoinError(JOIN_ERRORS[code]);
        setPhase({ kind: "join" });
      }
    },
    [roomId, onEvent],
  );

  // The creator arrives with password and name handed over in memory.
  useEffect(() => {
    handoffRef.current ??= takeHandoff(roomId);
    const h = handoffRef.current;
    if (h) void join({ password: h.password, name: h.name });
  }, [roomId, join]);

  useEffect(() => () => clientRef.current?.close(), []);

  // Save this tab's chat, encrypted under K, so a reload can restore it.
  useEffect(() => {
    const k = clientRef.current?.key;
    if (phase.kind !== "chat" || !k || !me) return;
    const t = setTimeout(() => void saveTranscript(roomId, k, { name: me.name, entries }), 300);
    return () => clearTimeout(t);
  }, [entries, me, phase.kind, roomId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [entries.length]);

  useEffect(() => {
    if (phase.kind !== "chat") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [phase.kind]);

  const submitJoin = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return setJoinError("Enter the room password.");
    if (!hasSession && !name.trim()) return setJoinError("Enter your name.");
    let adminKey: string | undefined;
    if (adminKeyInput.trim()) {
      adminKey = normalizeAdminKey(adminKeyInput) ?? undefined;
      if (!adminKey) return setJoinError("That doesn't look like an admin key (ADM-XXXX-XXXX-XXXX-XXXX-XXXX).");
    }
    void join({ password, name: hasSession ? undefined : name.trim(), adminKey });
  };

  const sendMessage = async () => {
    const body = text.trim();
    const client = clientRef.current;
    if (!body || !client || !me || body.length > MAX_TEXT) return;
    try {
      await client.send(body);
      setText("");
      setEntries((es) => [...es, { kind: "msg", seat: me.seat, name: me.name, text: body, ts: Date.now(), mine: true }]);
      activity();
    } catch {
      toast.error("Not connected. Your message wasn't sent.");
    }
  };

  const changePassword = async (password: string) => {
    await clientRef.current!.changePassword(password);
    setPwDialog(false);
    toast.success("Password changed. Share the new one only with people who should be able to join.");
  };

  const kick = async (password: string) => {
    await clientRef.current!.kick(kickTarget!.seat, password);
    setKickTarget(undefined);
    toast.success("Removed. Share the new password only with the people who are staying.");
  };

  const clearChat = () => {
    clientRef.current?.clear();
    deleteTranscript(roomId);
    setEntries([system("You cleared the chat")]);
    setConfirming(undefined);
  };

  const leave = () => {
    const wasAdmin = me?.isAdmin;
    clientRef.current?.leave();
    setConfirming(undefined);
    end(wasAdmin ? "You deleted the room. Everything in it is gone." : "You left the room.");
  };

  // Panic exit: one click, no confirm. Leave (admin: deletes the room), wipe, go.
  const evacuate = () => {
    clientRef.current?.leave();
    clientRef.current = undefined;
    evacuateStorage();
    // replace, not assign: the chat page drops out of this tab's Back history
    window.location.replace("https://www.google.com");
  };

  const evacuateBar = (
    <div className="flex items-center justify-end mb-3">
      <Button type="button" variant="destructive" size="sm" onClick={evacuate}>
        Evacuate
      </Button>
      <InfoTip
        label="What Evacuate does"
        content={`Leaves instantly and wipes everything this chat stored in this browser, then sends you to Google. It can't erase your browser history, clipboard, screenshots or what others saw.${me?.isAdmin ? " As admin, this deletes the room for everyone." : ""}`}
      />
    </div>
  );

  if (phase.kind === "ended") {
    return (
      <>
        {evacuateBar}
        <Card className="p-8 shadow-lg border-2 text-center space-y-4">
        <h1 className="text-xl font-semibold">Chat ended</h1>
        <p className="text-muted-foreground">{phase.text}</p>
        <Button asChild variant="outline">
          <Link href="/">Back to AnonDrop</Link>
        </Button>
        </Card>
      </>
    );
  }

  if (phase.kind !== "chat") {
    const connecting = phase.kind === "connecting";
    return (
      <>
        {evacuateBar}
        <Card className="p-8 shadow-lg border-2">
        <form onSubmit={submitJoin} className="space-y-6">
          <div>
            <h1 className="text-xl font-semibold">Join private chat</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {hasSession
                ? "Enter the password again to get back into the room. If the admin changed it, you need the new one."
                : "You'll only see messages sent after you join."}
            </p>
          </div>

          {!hasSession && (
            <div className="space-y-2">
              <Label htmlFor="join-name">Your name</Label>
              <Input
                id="join-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={CHAT_NAME_MAX}
                autoComplete="off"
                disabled={connecting}
              />
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center">
              <Label htmlFor="join-password">Room password</Label>
              <InfoTip content={PASSWORD_TIP} />
            </div>
            <div className="relative">
              <Input
                id="join-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="off"
                disabled={connecting}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute right-0 top-0 h-full px-3 hover:bg-transparent"
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <EyeOff className="h-4 w-4 text-muted-foreground" /> : <Eye className="h-4 w-4 text-muted-foreground" />}
                <span className="sr-only">{showPassword ? "Hide password" : "Show password"}</span>
              </Button>
            </div>
          </div>

          {!hasSession && (
            <div className="space-y-2">
              <div className="flex items-center">
                <Label htmlFor="join-admin-key">Admin key (optional)</Label>
                <InfoTip content="Only for the room's creator. Leave empty to join as a member." />
              </div>
              <Input
                id="join-admin-key"
                value={adminKeyInput}
                onChange={(e) => setAdminKeyInput(e.target.value)}
                placeholder="ADM-XXXX-XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                disabled={connecting}
              />
            </div>
          )}

          {joinError && (
            <p role="alert" className="text-sm text-destructive">
              {joinError}
            </p>
          )}

          <Button type="submit" className="w-full" disabled={connecting}>
            {connecting ? "Joining..." : "Join"}
          </Button>
        </form>
        </Card>
      </>
    );
  }

  const admin = members.find((m) => m.isAdmin);

  return (
    <>
      {evacuateBar}
      <Card className="shadow-lg border-2 flex flex-col h-[calc(100dvh-7rem)] md:h-[calc(100dvh-9rem)]">
      <div className="p-4 border-b space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center text-sm text-muted-foreground">
            <span>
              {members.length}/{MAX_MEMBERS} people
            </span>
            <InfoTip content="Up to 5 people, including the admin." />
          </div>
          <div className="flex items-center gap-3">
            {me?.isAdmin && (
              <div className="flex items-center">
                <Button type="button" variant="outline" size="sm" onClick={() => setPwDialog(true)}>
                  Change password
                </Button>
                <InfoTip content="New people will need the new password. People already here stay connected." />
              </div>
            )}
            {me?.isAdmin && (
              <div className="flex items-center">
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirming("clear")}>
                  Clear chat
                </Button>
                <InfoTip content="Deletes all messages from everyone's screen. It can't undo screenshots or copies." />
              </div>
            )}
            <div className="flex items-center">
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirming("leave")}>
                {me?.isAdmin ? "Leave group" : "Leave"}
              </Button>
              {me?.isAdmin && <InfoTip content="Deletes the room and everything in it for everyone." />}
            </div>
          </div>
        </div>
        <ul className="flex flex-wrap gap-2 text-sm" aria-label="People in this room">
          {members.map((m) => (
            <li key={m.seat} className="flex items-center rounded-full bg-muted px-3 py-1">
              <span className="truncate max-w-[10rem]">{m.name}</span>
              {m.seat === me?.seat && <span className="ml-1 text-muted-foreground">(you)</span>}
              {m.isAdmin && (
                <span className="ml-2 rounded bg-primary px-1.5 text-xs text-primary-foreground">Admin</span>
              )}
              {m === admin && <InfoTip content="Room creator. Can remove people, clear the chat and delete the room." />}
              {me?.isAdmin && !m.isAdmin && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="ml-1 h-5 w-5"
                  onClick={() => setKickTarget(m)}
                >
                  <X className="h-3 w-3" />
                  <span className="sr-only">Remove {m.name}</span>
                </Button>
              )}
            </li>
          ))}
        </ul>
        {me?.isAdmin && members.length > 1 && (
          <div className="flex items-center text-xs text-muted-foreground">
            <span>To remove someone, use the × next to their name.</span>
            <InfoTip content="Removes this person and changes the room's key so they can't read new messages. You'll set a new password; share it only with people who should still be able to join." />
          </div>
        )}
        {clock && (
          <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground" role="timer">
            <span className="flex items-center">
              <span>
                Deleted in{" "}
                <span className="font-mono text-foreground">{formatTimeLeft(Math.min(clock.idleAt, clock.endAt) - now)}</span>
                {clock.idleAt < clock.endAt ? " unless someone writes" : ""}
              </span>
              <InfoTip
                content={`Time until the room is deleted. Any message resets the ${Math.round(clock.idleTimeoutMs / 60_000)}-minute inactivity timer. The lifetime limit never resets.`}
              />
            </span>
            <span>
              Lifetime left: <span className="font-mono">{formatTimeLeft(clock.endAt - now)}</span>
            </span>
          </div>
        )}
        {reconnecting && (
          <p role="status" className="text-sm text-muted-foreground">
            Connection lost. Reconnecting...
          </p>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-2" aria-live="polite">
        {entries.map((e, i) =>
          e.kind === "system" ? (
            <p key={i} className="text-center text-xs text-muted-foreground">
              {e.text}
            </p>
          ) : (
            <div key={i} className={cn("flex flex-col", e.mine ? "items-end" : "items-start")}>
              {!e.mine && <span className="text-xs text-muted-foreground mb-0.5">{e.name}</span>}
              <p
                className={cn(
                  "max-w-[85%] rounded-lg px-3 py-2 whitespace-pre-wrap break-words",
                  e.mine ? "bg-primary text-primary-foreground" : "bg-muted",
                )}
              >
                {e.text}
              </p>
            </div>
          ),
        )}
        <div ref={bottomRef} />
      </div>

      <form
        className="p-4 border-t flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void sendMessage();
        }}
      >
        <div className="flex-1">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
              }
            }}
            maxLength={MAX_TEXT}
            rows={2}
            placeholder="Write a message"
            aria-label="Message"
            className="min-h-[2.5rem] resize-none"
          />
          <p className="text-xs text-muted-foreground text-right mt-1">
            {text.length}/{MAX_TEXT}
          </p>
        </div>
        <Button type="submit" size="icon" disabled={!text.trim() || reconnecting} className="mb-5">
          <Send className="h-4 w-4" />
          <span className="sr-only">Send</span>
        </Button>
      </form>

      <Dialog open={pwDialog} onOpenChange={setPwDialog}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-md mx-auto">
          <DialogHeader className="!text-left">
            <DialogTitle>Change the room password</DialogTitle>
            <DialogDescription className="text-left">
              People already here stay connected. Anyone joining, reloading or reconnecting after a drop will need the
              new password.
            </DialogDescription>
          </DialogHeader>
          <NewPasswordForm submitLabel="Change password" onSubmit={changePassword} onCancel={() => setPwDialog(false)} />
        </DialogContent>
      </Dialog>

      <Dialog open={kickTarget !== undefined} onOpenChange={(o) => !o && setKickTarget(undefined)}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-md mx-auto">
          <DialogHeader className="!text-left">
            <DialogTitle>Remove {kickTarget?.name}?</DialogTitle>
            <DialogDescription className="text-left">
              They are disconnected at once, and the room switches to a new key so they can&apos;t read anything sent after
              this. Set a new password: the old one stops working, and anyone who drops or reloads will need the new
              one. Share it only with the people who are staying.
            </DialogDescription>
          </DialogHeader>
          <NewPasswordForm submitLabel="Remove" onSubmit={kick} onCancel={() => setKickTarget(undefined)} />
        </DialogContent>
      </Dialog>

      <Dialog open={confirming !== undefined} onOpenChange={(o) => !o && setConfirming(undefined)}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-md mx-auto">
          <DialogHeader className="!text-left">
            <DialogTitle>
              {confirming === "clear"
                ? "Clear the chat for everyone?"
                : me?.isAdmin
                  ? "Delete the room for everyone?"
                  : "Leave the room?"}
            </DialogTitle>
            <DialogDescription className="text-left">
              {confirming === "clear"
                ? "Every message disappears from everyone's screen, including their saved copy. It can't undo screenshots or copies, and the room stays open."
                : me?.isAdmin
                  ? "You're the admin, so leaving deletes the room and everything in it for everyone. This can't be undone."
                  : "Your seat is freed and the others see that you left. You'd need the password to come back."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setConfirming(undefined)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirming === "clear" ? clearChat : leave}>
              {confirming === "clear" ? "Clear chat" : me?.isAdmin ? "Delete room" : "Leave"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </Card>
    </>
  );
}

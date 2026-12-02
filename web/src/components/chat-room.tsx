"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ButtonWithInfo, InfoTip } from "@/components/info-tip";
import { ChatComposer, MAX_TEXT } from "@/components/chat-composer";
import { ChatJoinForm } from "@/components/chat-join-form";
import { NewPasswordForm } from "@/components/new-password-form";
import { chatSocketUrl } from "@/lib/api";
import { cn, formatTimeLeft } from "@/lib/utils";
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
  createTranscriptSaver,
  deleteTranscript,
  evacuateStorage,
  loadAdminKey,
  loadSessionToken,
  loadTranscript,
  saveAdminKey,
  saveSessionToken,
  takeHandoff,
  type Entry,
  type Handoff,
  type Transcript,
} from "@/lib/chat-storage";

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
  left: "This room was opened in another tab, so this one was disconnected.",
  not_found: "This room doesn't exist anymore.",
  password_changed: "The room password changed. Ask the admin for the new one.",
  kicked: "The admin removed you from the room.",
  network: "Lost the connection to the room.",
};

type Phase =
  | { kind: "join" }
  | { kind: "connecting" }
  | { kind: "chat" }
  | { kind: "ended"; text: string };

export function ChatRoom({ roomId }: { roomId: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "join" });
  // ChatRoom only renders in the browser (the room ID comes from the URL fragment).
  const [hasSession, setHasSession] = useState(() => Boolean(loadSessionToken(roomId)));
  const [joinError, setJoinError] = useState("");

  const [me, setMe] = useState<{ seat: string; isAdmin: boolean; name: string }>();
  const [members, setMembers] = useState<Member[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pwDialog, setPwDialog] = useState(false);
  const [kickTarget, setKickTarget] = useState<Member>();
  // Deadlines in this device's clock, built from the durations the server sends.
  const [clock, setClock] = useState<{ idleAt: number; endAt: number; idleTimeoutMs: number }>();
  const [now, setNow] = useState(() => Date.now());
  const clockRef = useRef(clock);
  clockRef.current = clock;

  const clientRef = useRef<ChatClient | undefined>(undefined);
  const [saver] = useState(() => createTranscriptSaver(roomId));
  const membersRef = useRef<Member[]>([]);
  // Our name, kept in memory across "the password changed, enter the new one", so the
  // rejoin can re-send it under the current key (the saved chat may be under an old one).
  const rejoinNameRef = useRef<string | undefined>(undefined);
  const handoffRef = useRef<Handoff | undefined>(undefined);
  const bottomRef = useRef<HTMLDivElement>(null);
  membersRef.current = members;
  const seatRef = useRef<string | undefined>(undefined);
  seatRef.current = me?.seat;

  const nameOf = (seat: string) => membersRef.current.find((m) => m.seat === seat)?.name ?? "Someone";
  const system = (text: string): Entry => ({ kind: "system", text, ts: Date.now() });
  const startClock = (w: Welcome) =>
    setClock({ idleAt: Date.now() + w.idleMs, endAt: Date.now() + w.lifetimeMs, idleTimeoutMs: w.idleTimeoutMs });
  const activity = () => setClock((c) => c && { ...c, idleAt: Date.now() + c.idleTimeoutMs });

  const end = useCallback(
    (text: string) => {
      clientRef.current?.close();
      clientRef.current = undefined;
      saver.stop(); // the room is over: no pending save may write it back
      clearRoom(roomId);
      setEntries([]); // drop decrypted messages from memory
      setMembers([]);
      setMe(undefined);
      setPhase({ kind: "ended", text });
    },
    [roomId, saver],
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
            rejoinNameRef.current = membersRef.current.find((m) => m.seat === seatRef.current)?.name;
            clientRef.current?.close();
            clientRef.current = undefined;
            saver.cancel();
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
    [end, roomId, saver], // nameOf reads a ref, so this never goes stale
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
          name: opts.name ?? rejoinNameRef.current,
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
    saver.schedule(k, { name: me.name, entries });
  }, [entries, me, phase.kind, saver]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [entries.length]);

  useEffect(() => {
    if (phase.kind !== "chat") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [phase.kind]);

  const sendMessage = async (body: string): Promise<boolean> => {
    const client = clientRef.current;
    if (!client || !me) return false;
    try {
      await client.send(body);
      setEntries((es) => [...es, { kind: "msg", seat: me.seat, name: me.name, text: body, ts: Date.now(), mine: true }]);
      activity();
      return true;
    } catch {
      toast.error("Not connected. Your message wasn't sent.");
      return false;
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
    setConfirmClear(false);
  };

  // The only way out: one click, no confirm. Leave (admin: deletes the room), wipe, go.
  const evacuate = () => {
    saver.stop(); // before the wipe, so a save already in progress can't write the chat back
    clientRef.current?.leave();
    clientRef.current = undefined;
    evacuateStorage();
    // replace, not assign: the chat page drops out of this tab's Back history
    window.location.replace("https://www.google.com");
  };

  const evacuateBar = (
    <div className="flex justify-end mb-3">
      <ButtonWithInfo
        variant="destructive"
        onClick={evacuate}
        info={
          me?.isAdmin
            ? "Deletes the group and everything in it for everyone, at once and without asking. Then wipes everything this chat stored in this browser and sends you to Google. It can't erase your browser history, clipboard, screenshots or what others saw."
            : "Leaves instantly and wipes everything this chat stored in this browser, then sends you to Google. It can't erase your browser history, clipboard, screenshots or what others saw."
        }
      >
        {me?.isAdmin ? "Delete group" : "Evacuate"}
      </ButtonWithInfo>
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
        <ChatJoinForm
          hasSession={hasSession}
          connecting={connecting}
          error={joinError}
          onError={setJoinError}
          onJoin={(o) => void join(o)}
        />
      </>
    );
  }

  const admin = members.find((m) => m.isAdmin);

  return (
    <>
      {evacuateBar}
      <Card className="shadow-lg border-2 flex flex-col h-[calc(100dvh-17rem)] md:h-[calc(100dvh-19rem)] min-h-[24rem]">
      <div className="p-4 border-b space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center text-sm text-muted-foreground">
            <span>
              {members.length}/{MAX_MEMBERS} people
            </span>
            <InfoTip content="Up to 5 people, including the admin." />
          </div>
          {me?.isAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <ButtonWithInfo
                onClick={() => setPwDialog(true)}
                info="New people will need the new password. People already here stay connected."
              >
                Change password
              </ButtonWithInfo>
              <ButtonWithInfo
                onClick={() => setConfirmClear(true)}
                info="Deletes all messages from everyone's screen. It can't undo screenshots or copies."
              >
                Clear chat
              </ButtonWithInfo>
            </div>
          )}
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

      <ChatComposer disabled={reconnecting} onSend={sendMessage} />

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

      <Dialog open={confirmClear} onOpenChange={setConfirmClear}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-md mx-auto">
          <DialogHeader className="!text-left">
            <DialogTitle>Clear the chat for everyone?</DialogTitle>
            <DialogDescription className="text-left">
              Every message disappears from everyone&apos;s screen, including their saved copy. It can&apos;t undo
              screenshots or copies, and the room stays open.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setConfirmClear(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={clearChat}>
              Clear chat
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </Card>
    </>
  );
}

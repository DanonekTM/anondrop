"use client";

import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { InfoTip } from "@/components/info-tip";
import { CHAT_NAME_MAX, PASSWORD_TIP } from "@/components/create-chat";
import { normalizeAdminKey } from "@/lib/chat-crypto";

// Name (unless we're coming back to a held seat), password and optional admin key.
export function ChatJoinForm({
  hasSession,
  connecting,
  error,
  onError,
  onJoin,
}: {
  hasSession: boolean;
  connecting: boolean;
  error: string;
  onError: (message: string) => void;
  onJoin: (opts: { password: string; name?: string; adminKey?: string }) => void;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [adminKeyInput, setAdminKeyInput] = useState("");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return onError("Enter the room password.");
    if (!hasSession && !name.trim()) return onError("Enter your name.");
    let adminKey: string | undefined;
    if (adminKeyInput.trim()) {
      adminKey = normalizeAdminKey(adminKeyInput) ?? undefined;
      if (!adminKey) return onError("That doesn't look like an admin key (ADM-XXXX-XXXX-XXXX-XXXX-XXXX).");
    }
    onJoin({ password, name: hasSession ? undefined : name.trim(), adminKey });
  };

  return (
    <Card className="p-8 shadow-lg border-2">
    <form onSubmit={submit} className="space-y-6">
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

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <Button type="submit" className="w-full" disabled={connecting}>
        {connecting ? "Joining..." : "Join"}
      </Button>
    </form>
    </Card>
  );
}

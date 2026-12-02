"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Eye, EyeOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Turnstile, resetTurnstile } from "@/components/ui/turnstile";
import { InfoTip } from "@/components/info-tip";
import { AdminKeyDialog } from "@/components/admin-key-dialog";
import { createChatRoom } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  deriveFromPassword,
  generateAdminKey,
  generateRoomKey,
  generateSalt,
  wrapRoomKey,
} from "@/lib/chat-crypto";
import { saveAdminKey, setHandoff } from "@/lib/chat-storage";

export const CHAT_PASSWORD_MIN = 10;
export const CHAT_NAME_MAX = 32;
export const PASSWORD_TIP =
  "Everyone needs this to join. It never leaves your browser. Choose at least 10 characters, and share it separately from the link.";

// Values must match chatLifetimes in internal/api/handlers/chat_handler.go
const LIFETIME_OPTIONS = [
  { value: "1h", label: "1 hour" },
  { value: "6h", label: "6 hours" },
  { value: "12h", label: "12 hours" },
  { value: "24h", label: "24 hours" },
] as const;

export function CreateChat() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [lifetime, setLifetime] = useState("12h");
  const [captchaToken, setCaptchaToken] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<{ roomId: string; adminKey: string; link: string }>();
  const captchaRef = useRef<HTMLDivElement>(null);

  const validate = () => {
    const e: Record<string, string> = {};
    if (!name.trim()) e.name = "Your name is required";
    if (password.length < CHAT_PASSWORD_MIN) e.password = `Use at least ${CHAT_PASSWORD_MIN} characters`;
    if (confirm !== password) e.confirm = "Passwords don't match";
    if (!captchaToken) e.captcha = "Please complete the captcha verification";
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || !validate()) return;
    setLoading(true);
    try {
      // K and the admin key are made here; the server gets only wrap(K), the join token and the admin key to hash.
      const roomKey = await generateRoomKey();
      const salt = generateSalt();
      const { wrapKey, joinToken } = await deriveFromPassword(password, salt);
      const adminKey = generateAdminKey();
      const { roomId } = await createChatRoom({
        salt,
        wrappedKey: await wrapRoomKey(roomKey, wrapKey),
        joinToken,
        adminKey,
        lifetime,
        captchaToken: captchaToken!,
      });

      saveAdminKey(roomId, adminKey);
      setHandoff({ roomId, password, name: name.trim() });
      setCreated({ roomId, adminKey, link: `${window.location.origin}/chat/#${roomId}` });
      setPassword("");
      setConfirm("");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create chat room";
      if (message.includes("captcha")) setErrors({ captcha: "Invalid captcha verification" });
      else toast.error(message);
    } finally {
      setCaptchaToken(undefined);
      resetTurnstile(captchaRef.current);
      setLoading(false);
    }
  };

  const errorClass = (field: string) => errors[field] && "border-destructive focus-visible:ring-destructive";

  return (
    <>
      <Card className="p-8 shadow-lg border-2">
        <form onSubmit={handleSubmit} className="space-y-6">
          <p className="text-sm text-muted-foreground">
            A private group chat for up to 5 people. Messages are encrypted in your browser, never stored, and the
            room is deleted after 30 minutes without messages.
          </p>

          <div className="space-y-2">
            <Label htmlFor="chat-name">Your name</Label>
            <Input
              id="chat-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={CHAT_NAME_MAX}
              autoComplete="off"
              className={cn(errorClass("name"))}
            />
            {errors.name && <p className="text-sm text-destructive">{errors.name}</p>}
          </div>

          <div className="space-y-2">
            <div className="flex items-center">
              <Label htmlFor="chat-password">Room password</Label>
              <InfoTip content={PASSWORD_TIP} />
            </div>
            <div className="relative">
              <Input
                id="chat-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={`At least ${CHAT_PASSWORD_MIN} characters`}
                autoComplete="new-password"
                className={cn(errorClass("password"))}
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
            {errors.password && <p className="text-sm text-destructive">{errors.password}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="chat-confirm">Confirm password</Label>
            <Input
              id="chat-confirm"
              type={showPassword ? "text" : "password"}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              className={cn(errorClass("confirm"))}
            />
            {errors.confirm && <p className="text-sm text-destructive">{errors.confirm}</p>}
          </div>

          <div className="space-y-2">
            <div className="flex items-center">
              <Label>Room lifetime</Label>
              <InfoTip content="The room is deleted after this time even if people are still chatting. It's also deleted after 30 minutes with no messages." />
            </div>
            <RadioGroup value={lifetime} onValueChange={setLifetime} className="grid grid-cols-2 gap-4">
              {LIFETIME_OPTIONS.map((o) => (
                <div key={o.value} className="flex items-center space-x-2">
                  <RadioGroupItem value={o.value} id={`lifetime-${o.value}`} />
                  <Label htmlFor={`lifetime-${o.value}`} className="cursor-pointer">
                    {o.label}
                  </Label>
                </div>
              ))}
            </RadioGroup>
          </div>

          <Turnstile onVerify={setCaptchaToken} id="create-chat" ref={captchaRef} />
          {errors.captcha && <p className="text-sm text-destructive">{errors.captcha}</p>}

          <Button type="submit" className="w-full" disabled={loading || !captchaToken}>
            {loading ? "Creating..." : captchaToken ? "Create Chat Room" : "Verifying you're human..."}
          </Button>
        </form>
      </Card>

      {created && (
        <AdminKeyDialog
          open
          adminKey={created.adminKey}
          link={created.link}
          onContinue={() => {
            const { roomId } = created;
            setCreated(undefined); // the admin key leaves memory; it's never shown again
            router.push(`/chat/#${roomId}`);
          }}
        />
      )}
    </>
  );
}

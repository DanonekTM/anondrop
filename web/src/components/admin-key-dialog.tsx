"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Check, Copy, Download, Link } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InfoTip } from "@/components/info-tip";

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="flex-shrink-0"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          toast.success("Copied to clipboard!");
          setTimeout(() => setCopied(false), 2000);
        } catch {
          toast.error("Failed to copy to clipboard");
        }
      }}
    >
      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
      <span className="sr-only">{label}</span>
    </Button>
  );
}

// Shown once after creating a room. It can't be closed until the creator confirms
// they saved the admin key, because the key is never shown again.
export function AdminKeyDialog({
  open,
  adminKey,
  link,
  onContinue,
}: {
  open: boolean;
  adminKey: string;
  link: string;
  onContinue: () => void;
}) {
  const [saved, setSaved] = useState(false);

  const download = () => {
    const text = `AnonDrop chat admin key\n\n${adminKey}\n\nTreat it like a password. With this key and the room password, anyone becomes the admin.\n`;
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "anondrop-admin-key.txt";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open={open}>
      <DialogContent
        className="w-[calc(100%-2rem)] sm:max-w-lg mx-auto [&>button:last-child]:hidden"
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="!text-left">
          <DialogTitle>Your chat room is ready</DialogTitle>
          <DialogDescription className="text-left">
            Save the admin key now. It is shown only this once.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          <div className="space-y-2">
            <div className="flex items-center">
              <Label>Admin key</Label>
              <InfoTip content="Proves you're the admin if you reload, close the tab or switch device. Shown only once. Anyone with this key and the password becomes admin." />
            </div>
            <div className="flex items-center space-x-2 bg-muted p-3 rounded-lg">
              <code className="font-mono text-sm font-semibold break-all flex-1">{adminKey}</code>
              <CopyButton value={adminKey} label="Copy admin key" />
              <Button type="button" variant="ghost" size="icon" className="flex-shrink-0" onClick={download}>
                <Download className="h-4 w-4" />
                <span className="sr-only">Download admin key</span>
              </Button>
            </div>
          </div>

          <div className="space-y-2 border-t pt-4">
            <div className="flex items-center">
              <Label>Invite link</Label>
              <InfoTip content="Send this to people you want to invite. They'll also need the password." />
            </div>
            <div className="flex items-center space-x-2 bg-muted p-3 rounded-lg overflow-hidden max-w-full">
              <Link className="h-4 w-4 text-muted-foreground flex-shrink-0" />
              <Input
                value={link}
                readOnly
                aria-label="Invite link"
                className="bg-transparent border-none focus-visible:ring-0 focus-visible:ring-offset-0 min-w-0 flex-1"
              />
              <CopyButton value={link} label="Copy invite link" />
            </div>
            <p className="text-sm text-muted-foreground">
              Share the password separately, not in the same message as the link.
            </p>
          </div>

          <div className="flex items-center space-x-2 border-t pt-4">
            <Checkbox id="saved-admin-key" checked={saved} onCheckedChange={(c) => setSaved(c === true)} />
            <Label htmlFor="saved-admin-key" className="cursor-pointer">
              I saved the admin key
            </Label>
          </div>

          <Button type="button" className="w-full" disabled={!saved} onClick={onContinue}>
            Enter the room
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

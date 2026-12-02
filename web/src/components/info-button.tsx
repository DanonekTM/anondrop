"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { HelpCircle } from "lucide-react";
import { useState } from "react";

export function InfoButton() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button variant="ghost" size="icon" onClick={() => setOpen(true)}>
        <HelpCircle className="h-5 w-5" />
        <span className="sr-only">Information</span>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-[425px] mx-auto max-h-[85dvh] overflow-y-auto">
          <DialogHeader className="!text-left">
            <DialogTitle>About AnonDrop</DialogTitle>
            <DialogDescription className="space-y-4 pt-4 overflow-x-hidden">
              <p className="text-left">
                AnonDrop.link lets you share confidential information privately
                and securely: as a one-time secret, or in a temporary group chat.
              </p>
              <div className="space-y-2">
                <h3 className="font-semibold text-left">Features:</h3>
                <ul className="list-disc pl-6 space-y-1 text-left">
                  <li>
                    End-to-end encryption ensures your secrets remain private
                  </li>
                  <li>Set expiry times for automatic deletion</li>
                  <li>Burn-after-reading option for one-time viewing</li>
                  <li>Custom names for easier secret retrieval</li>
                  <li>
                    Temporary group chat for up to 5 people, end-to-end
                    encrypted, with no message history
                  </li>
                  <li>No registration required</li>
                  <li>No logs or tracking</li>
                </ul>
              </div>
              <div className="space-y-2">
                <h3 className="font-semibold text-left">Sharing a secret:</h3>
                <ol className="list-decimal pl-6 space-y-1 text-left">
                  <li>Enter your secret message</li>
                  <li>Set a strong password</li>
                  <li>Choose expiry time or burn-after-reading</li>
                  <li>
                    Share the generated link or the secret&apos;s name and
                    password with the recipient.
                  </li>
                </ol>
              </div>
              <div className="space-y-2">
                <h3 className="font-semibold text-left">Chatting:</h3>
                <ol className="list-decimal pl-6 space-y-1 text-left">
                  <li>
                    Open the Chat tab, pick your name, a room password and how
                    long the room may live
                  </li>
                  <li>
                    Save the admin key, then share the link and, separately,
                    the password
                  </li>
                  <li>
                    People who join see only messages sent after they arrive
                  </li>
                  <li>
                    Use Evacuate (Delete group for the admin) to leave
                    instantly and wipe the chat from your browser
                  </li>
                </ol>
              </div>
              <p className="text-sm text-muted-foreground text-left">
                Secrets are deleted after expiry or burned after reading. Chat
                rooms are deleted after 30 minutes without messages, or when
                their lifetime ends, and are never written to disk.
              </p>
            </DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
}

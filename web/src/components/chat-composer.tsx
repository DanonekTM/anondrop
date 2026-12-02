"use client";

import { useState } from "react";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

export const MAX_TEXT = 4000;

// The message box with Send inside it. Enter sends, Shift+Enter adds a line.
// The text is cleared only when onSend reports the message went out.
export function ChatComposer({ disabled, onSend }: { disabled: boolean; onSend: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState("");

  const send = async () => {
    const body = text.trim();
    if (!body || body.length > MAX_TEXT || disabled) return;
    if (await onSend(body)) setText("");
  };

  return (
    <form
      className="p-4 border-t"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {/* One box: the text field and the Send button inside it, one focus outline around both */}
      <div className="flex items-end gap-2 rounded-lg border border-input bg-background p-1.5 focus-within:ring-2 focus-within:ring-ring">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          maxLength={MAX_TEXT}
          rows={1}
          placeholder="Write a message"
          aria-label="Message"
          // grows with the text where the browser supports field-sizing; otherwise one line that scrolls
          className="flex-1 min-h-9 max-h-40 resize-none border-0 bg-transparent px-2 py-2 [field-sizing:content] focus-visible:ring-0 focus-visible:ring-offset-0"
        />
        <Button type="submit" size="icon" disabled={!text.trim() || disabled} className="h-9 w-9 flex-shrink-0">
          <Send className="h-4 w-4" />
          <span className="sr-only">Send</span>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground text-right mt-1">
        {text.length}/{MAX_TEXT}
      </p>
    </form>
  );
}

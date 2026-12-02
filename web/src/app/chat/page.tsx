"use client";

import { useEffect, useState } from "react";
import { ChatRoom } from "@/components/chat-room";
import { SiteLogo } from "@/components/site-logo";

// The room ID lives in the URL fragment, which browsers never send to the server.
export default function ChatPage() {
  const [roomId, setRoomId] = useState<string | null>();

  useEffect(() => {
    const read = () => setRoomId(window.location.hash.slice(1) || null);
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  return (
    <main className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-3xl">
        <div className="flex justify-center mb-6">
          <SiteLogo withName />
        </div>
        {roomId === null && (
          <p className="text-center text-muted-foreground">
            This link has no chat room in it. Ask for the full invite link.
          </p>
        )}
        {roomId && <ChatRoom key={roomId} roomId={roomId} />}
      </div>
    </main>
  );
}

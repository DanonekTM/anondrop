import type { EncryptedContent } from "@/lib/secret-view";

const API_URL = process.env.NEXT_PUBLIC_API_URL;

interface CreateSecretRequest {
  encryptedContent: EncryptedContent;
  customName?: string;
  expiresIn?: string; // "10m" | "30m" | "1h" | "24h" | "7d"; the server computes the expiry
  maxViews?: number;
  captchaToken: string;
}

export interface ViewSecretRequest {
  captchaToken: string;
}

export interface ViewSecretResponse {
  encryptedContent: EncryptedContent;
  expiresAt?: string;
  isBurnAfterReading?: boolean;
}

export async function createSecret(data: CreateSecretRequest) {
  const response = await fetch(`${API_URL}/api/secrets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || "Failed to create secret");
  }

  return response.json();
}

export async function viewSecret(id: string, request: ViewSecretRequest): Promise<ViewSecretResponse> {
  const response = await fetch(`${API_URL}/api/secrets/${id}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || "Failed to view secret");
  }

  return response.json();
}

export async function viewSecretByName(name: string, request: ViewSecretRequest): Promise<ViewSecretResponse> {
  const response = await fetch(`${API_URL}/api/secrets/name/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || "Failed to view secret");
  }

  return response.json();
} 
export interface CreateChatRoomRequest {
  salt: string;
  wrappedKey: string;
  joinToken: string;
  adminKey: string; // the server stores only its hash
  lifetime: string; // "1h" | "6h" | "12h" | "24h"
  captchaToken: string;
}

export async function createChatRoom(data: CreateChatRoomRequest): Promise<{ roomId: string }> {
  const response = await fetch(`${API_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || "Failed to create chat room");
  }

  return response.json();
}

// Same origin in production (nginx proxies /api); NEXT_PUBLIC_API_URL in dev.
export function chatSocketUrl(): string {
  const base = API_URL || window.location.origin;
  return base.replace(/^http/, "ws") + "/api/chat/ws";
}

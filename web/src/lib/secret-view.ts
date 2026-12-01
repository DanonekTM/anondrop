import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import { decrypt } from "@/lib/encryption";

// Must match MinCustomNameLength / MaxCustomNameLength in internal/models/secret.go
export const CUSTOM_NAME_MIN = 10;
export const CUSTOM_NAME_MAX = 32;
export const NAME_REGEX = /^[a-zA-Z0-9]*$/;

export interface EncryptedContent {
  encrypted: string;
  salt: string;
  iv: string;
}

export interface SecretInfo {
  expiresAt?: string;
  isBurnAfterReading?: boolean;
}

/** Decrypts the secret, or shows an error toast and returns null. */
export async function decryptOrToast(
  content: EncryptedContent,
  password: string
): Promise<string | null> {
  try {
    return await decrypt(content.encrypted, content.salt, content.iv, password);
  } catch (error) {
    if (error instanceof Error && error.name === "OperationError") {
      toast.error("Invalid password. Please try again.");
    } else {
      console.error("Unexpected decryption error:", error);
      toast.error("Failed to decrypt the message. Please try again.");
    }
    return null;
  }
}

export function secretStatusMessage(info?: SecretInfo): string {
  if (info?.expiresAt && !info.isBurnAfterReading) {
    const timeLeft = formatDistanceToNow(new Date(info.expiresAt), {
      addSuffix: true,
    });
    return `This secret will expire ${timeLeft}`;
  }
  return "This message is only visible until you close this tab";
}

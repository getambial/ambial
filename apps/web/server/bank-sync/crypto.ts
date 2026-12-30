import "server-only";

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { StoreError } from "@/server/store-error";

export class BankSyncCryptoError extends StoreError {}

export type EncryptedCredentials = {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
};

const KEY_INFO = "ambial-bank-sync-credentials-v1";
const KEY_SALT = "ambial-bank-sync-salt-v1";
const MIN_SECRET_LENGTH = 16;

function deriveKey(rawSecret?: string): Buffer {
  const secret =
    rawSecret ??
    (process.env.AMBIAL_BANK_SYNC_KEY?.trim() || process.env.AMBIAL_SECRET?.trim() || "");
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new BankSyncCryptoError(
      "validation",
      "AMBIAL_SECRET (at least 16 characters) is required to encrypt connected bank credentials.",
    );
  }
  return Buffer.from(hkdfSync("sha256", secret, KEY_SALT, KEY_INFO, 32));
}

function buildAad(companyId: string, connectorId: string, connectionId: string): Buffer {
  return Buffer.from(`${companyId}:${connectorId}:${connectionId}`, "utf8");
}

/**
 * Encrypts connector credentials at rest with AES-256-GCM bound to
 * (companyId, connectorId, connectionId) via AAD so ciphertext cannot be replayed
 * across companies, connectors or connections.
 */
export function encryptCredentials(
  payload: Record<string, unknown>,
  companyId: string,
  connectorId: string,
  connectionId: string,
  rawSecret?: string,
): EncryptedCredentials {
  const key = deriveKey(rawSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(buildAad(companyId, connectorId, connectionId));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64url"),
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    keyVersion: 1,
  };
}

export function decryptCredentials<T extends Record<string, unknown>>(
  encrypted: Pick<EncryptedCredentials, "ciphertext" | "iv" | "tag">,
  companyId: string,
  connectorId: string,
  connectionId: string,
  rawSecret?: string,
): T {
  const key = deriveKey(rawSecret);
  try {
    const iv = Buffer.from(encrypted.iv, "base64url");
    const tag = Buffer.from(encrypted.tag, "base64url");
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      throw new Error("Invalid IV or auth tag length.");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(buildAad(companyId, connectorId, connectionId));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encrypted.ciphertext, "base64url")),
      decipher.final(),
    ]);
    const parsed = JSON.parse(decrypted.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid decrypted credential payload.");
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof BankSyncCryptoError) throw error;
    throw new BankSyncCryptoError(
      "conflict",
      "Connected bank credentials could not be decrypted. Reconnect the feed to re-store credentials.",
    );
  }
}

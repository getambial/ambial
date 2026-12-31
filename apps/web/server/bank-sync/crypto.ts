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

const KEY_INFO_PREFIX = "ambial-bank-sync-credentials-v";
const KEY_SALT = "ambial-bank-sync-salt-v1";
const MIN_SECRET_LENGTH = 16;

export function activeKeyVersion(): number {
  const raw = process.env.AMBIAL_BANK_SYNC_KEY_VERSION?.trim();
  if (!raw) return 1;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 32_767) {
    throw new BankSyncCryptoError(
      "validation",
      "AMBIAL_BANK_SYNC_KEY_VERSION must be a positive integer.",
    );
  }
  return parsed;
}

function parsePreviousKeysEnv(): Record<number, string> {
  const raw = process.env.AMBIAL_BANK_SYNC_PREVIOUS_KEYS?.trim();
  if (!raw) return {};
  const result: Record<number, string> = {};
  for (const entry of raw.split(",")) {
    const idx = entry.indexOf(":");
    if (idx <= 0) continue;
    const version = Number(entry.slice(0, idx).trim());
    const secret = entry.slice(idx + 1).trim();
    if (Number.isInteger(version) && version >= 1 && secret) {
      result[version] = secret;
    }
  }
  return result;
}

function resolveSecretForVersion(
  keyVersion: number,
  rawSecret?: string,
  keyRing?: Record<number, string>,
): string {
  if (keyRing && typeof keyRing[keyVersion] === "string" && keyRing[keyVersion].trim()) {
    return keyRing[keyVersion].trim();
  }
  const versionedEnv = process.env[`AMBIAL_BANK_SYNC_KEY_V${keyVersion}`]?.trim();
  if (versionedEnv) return versionedEnv;

  const previousKeys = parsePreviousKeysEnv();
  if (previousKeys[keyVersion]) return previousKeys[keyVersion];

  if (rawSecret !== undefined) {
    return rawSecret.trim();
  }

  const currentVersion = activeKeyVersion();
  if (keyVersion === currentVersion) {
    return process.env.AMBIAL_BANK_SYNC_KEY?.trim() || process.env.AMBIAL_SECRET?.trim() || "";
  }
  return "";
}

function deriveKey(
  keyVersion: number,
  rawSecret?: string,
  keyRing?: Record<number, string>,
): Buffer {
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new BankSyncCryptoError("validation", "Invalid encryption key version.");
  }
  const secret = resolveSecretForVersion(keyVersion, rawSecret, keyRing);
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new BankSyncCryptoError(
      "validation",
      keyVersion === activeKeyVersion()
        ? "AMBIAL_BANK_SYNC_KEY or AMBIAL_SECRET (at least 16 characters) is required to encrypt connected bank credentials."
        : `Encryption key for version ${keyVersion} (AMBIAL_BANK_SYNC_KEY_V${keyVersion}) is not configured.`,
    );
  }
  return Buffer.from(hkdfSync("sha256", secret, KEY_SALT, `${KEY_INFO_PREFIX}${keyVersion}`, 32));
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
  options?: { keyVersion?: number; keyRing?: Record<number, string> },
): EncryptedCredentials {
  const keyVersion = options?.keyVersion ?? activeKeyVersion();
  const key = deriveKey(keyVersion, rawSecret, options?.keyRing);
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
    keyVersion,
  };
}

export function decryptCredentials<T extends Record<string, unknown>>(
  encrypted: Pick<EncryptedCredentials, "ciphertext" | "iv" | "tag"> & { keyVersion?: number },
  companyId: string,
  connectorId: string,
  connectionId: string,
  rawSecret?: string,
  options?: { keyRing?: Record<number, string> },
): T {
  const keyVersion = encrypted.keyVersion ?? 1;
  const key = deriveKey(keyVersion, rawSecret, options?.keyRing);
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

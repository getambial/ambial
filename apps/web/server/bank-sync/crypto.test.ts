import { describe, expect, it, vi } from "vitest";
import {
  activeKeyVersion,
  BankSyncCryptoError,
  decryptCredentials,
  encryptCredentials,
} from "./crypto";

vi.mock("server-only", () => ({}));

const SECRET_V1 = "test-secret-for-bank-sync-encryption-v1-0123456789";
const SECRET_V2 = "test-secret-for-bank-sync-encryption-v2-9876543210";

describe("bank sync credential encryption", () => {
  it("encrypts and decrypts payloads with unique random IVs", () => {
    const first = encryptCredentials(
      { token: "rk_live_secret_1" },
      "comp-a",
      "stripe",
      "conn-1",
      SECRET_V1,
    );
    const second = encryptCredentials(
      { token: "rk_live_secret_1" },
      "comp-a",
      "stripe",
      "conn-1",
      SECRET_V1,
    );
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.ciphertext).not.toContain("rk_live_secret_1");
    expect(
      decryptCredentials<{ token: string }>(first, "comp-a", "stripe", "conn-1", SECRET_V1),
    ).toEqual({
      token: "rk_live_secret_1",
    });
  });

  it("prevents replaying ciphertext across companies, connectors or connections via AAD", () => {
    const encrypted = encryptCredentials(
      { token: "starling-pat" },
      "comp-a",
      "starling",
      "conn-1",
      SECRET_V1,
    );
    expect(() => decryptCredentials(encrypted, "comp-b", "starling", "conn-1", SECRET_V1)).toThrow(
      BankSyncCryptoError,
    );
    expect(() => decryptCredentials(encrypted, "comp-a", "stripe", "conn-1", SECRET_V1)).toThrow(
      BankSyncCryptoError,
    );
    expect(() => decryptCredentials(encrypted, "comp-a", "starling", "conn-2", SECRET_V1)).toThrow(
      BankSyncCryptoError,
    );
  });

  it("supports versioned key rotation and environment variable precedence", () => {
    const keyRing = { 1: SECRET_V1, 2: SECRET_V2 };
    const encV1 = encryptCredentials(
      { token: "legacy-token" },
      "comp-a",
      "starling",
      "conn-1",
      undefined,
      { keyVersion: 1, keyRing },
    );
    const encV2 = encryptCredentials(
      { token: "rotated-token" },
      "comp-a",
      "starling",
      "conn-1",
      undefined,
      { keyVersion: 2, keyRing },
    );
    expect(encV1.keyVersion).toBe(1);
    expect(encV2.keyVersion).toBe(2);
    expect(
      decryptCredentials<{ token: string }>(encV1, "comp-a", "starling", "conn-1", undefined, {
        keyRing,
      }),
    ).toEqual({ token: "legacy-token" });
    expect(
      decryptCredentials<{ token: string }>(encV2, "comp-a", "starling", "conn-1", undefined, {
        keyRing,
      }),
    ).toEqual({ token: "rotated-token" });

    // Decrypting v1 payload using only v2 key must fail cleanly
    expect(() =>
      decryptCredentials(encV1, "comp-a", "starling", "conn-1", undefined, {
        keyRing: { 2: SECRET_V2 },
      }),
    ).toThrow(BankSyncCryptoError);

    // Env key precedence: AMBIAL_BANK_SYNC_KEY_V<n> > AMBIAL_BANK_SYNC_KEY > AMBIAL_SECRET
    const saved = {
      key: process.env.AMBIAL_BANK_SYNC_KEY,
      ver: process.env.AMBIAL_BANK_SYNC_KEY_VERSION,
      v1: process.env.AMBIAL_BANK_SYNC_KEY_V1,
      secret: process.env.AMBIAL_SECRET,
    };
    try {
      process.env.AMBIAL_BANK_SYNC_KEY = "";
      process.env.AMBIAL_BANK_SYNC_KEY_VERSION = "1";
      delete process.env.AMBIAL_BANK_SYNC_KEY_V1;
      process.env.AMBIAL_SECRET = SECRET_V1;
      expect(activeKeyVersion()).toBe(1);
      const envEncV1 = encryptCredentials({ token: "env-v1" }, "comp-a", "starling", "conn-1");

      // Rotate to v2 while retaining v1 in AMBIAL_BANK_SYNC_PREVIOUS_KEYS (forwarded in compose.prod.yaml)
      process.env.AMBIAL_BANK_SYNC_PREVIOUS_KEYS = `1:${SECRET_V1}`;
      process.env.AMBIAL_BANK_SYNC_KEY = SECRET_V2;
      process.env.AMBIAL_BANK_SYNC_KEY_VERSION = "2";
      expect(activeKeyVersion()).toBe(2);
      const envEncV2 = encryptCredentials({ token: "env-v2" }, "comp-a", "starling", "conn-1");
      expect(envEncV2.keyVersion).toBe(2);

      // Both old v1 and new v2 rows decrypt cleanly after rotation
      expect(
        decryptCredentials<{ token: string }>(envEncV1, "comp-a", "starling", "conn-1"),
      ).toEqual({ token: "env-v1" });
      expect(
        decryptCredentials<{ token: string }>(envEncV2, "comp-a", "starling", "conn-1"),
      ).toEqual({ token: "env-v2" });
    } finally {
      delete process.env.AMBIAL_BANK_SYNC_PREVIOUS_KEYS;
      if (saved.key === undefined) delete process.env.AMBIAL_BANK_SYNC_KEY;
      else process.env.AMBIAL_BANK_SYNC_KEY = saved.key;
      if (saved.ver === undefined) delete process.env.AMBIAL_BANK_SYNC_KEY_VERSION;
      else process.env.AMBIAL_BANK_SYNC_KEY_VERSION = saved.ver;
      if (saved.v1 === undefined) delete process.env.AMBIAL_BANK_SYNC_KEY_V1;
      else process.env.AMBIAL_BANK_SYNC_KEY_V1 = saved.v1;
      if (saved.secret === undefined) delete process.env.AMBIAL_SECRET;
      else process.env.AMBIAL_SECRET = saved.secret;
    }
  });

  it("rejects tampered ciphertext, truncated tags and short secrets", () => {
    const encrypted = encryptCredentials(
      { token: "secret" },
      "comp-a",
      "starling",
      "conn-1",
      SECRET_V1,
    );
    const bytes = Buffer.from(encrypted.ciphertext, "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    const tampered = { ...encrypted, ciphertext: bytes.toString("base64url") };
    expect(() => decryptCredentials(tampered, "comp-a", "starling", "conn-1", SECRET_V1)).toThrow(
      BankSyncCryptoError,
    );
    const truncatedTag = { ...encrypted, tag: Buffer.alloc(8).toString("base64url") };
    expect(() =>
      decryptCredentials(truncatedTag, "comp-a", "starling", "conn-1", SECRET_V1),
    ).toThrow(BankSyncCryptoError);
    expect(() =>
      encryptCredentials({ token: "secret" }, "comp-a", "starling", "conn-1", "short"),
    ).toThrow(BankSyncCryptoError);
  });
});

import { describe, expect, it, vi } from "vitest";
import { BankSyncCryptoError, decryptCredentials, encryptCredentials } from "./crypto";

vi.mock("server-only", () => ({}));

const SECRET = "test-secret-for-bank-sync-encryption-0123456789";

describe("bank sync credential encryption", () => {
  it("encrypts and decrypts payloads with unique random IVs", () => {
    const first = encryptCredentials(
      { token: "rk_live_secret_1" },
      "comp-a",
      "stripe",
      "conn-1",
      SECRET,
    );
    const second = encryptCredentials(
      { token: "rk_live_secret_1" },
      "comp-a",
      "stripe",
      "conn-1",
      SECRET,
    );
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.ciphertext).not.toContain("rk_live_secret_1");
    expect(
      decryptCredentials<{ token: string }>(first, "comp-a", "stripe", "conn-1", SECRET),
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
      SECRET,
    );
    expect(() => decryptCredentials(encrypted, "comp-b", "starling", "conn-1", SECRET)).toThrow(
      BankSyncCryptoError,
    );
    expect(() => decryptCredentials(encrypted, "comp-a", "stripe", "conn-1", SECRET)).toThrow(
      BankSyncCryptoError,
    );
    expect(() => decryptCredentials(encrypted, "comp-a", "starling", "conn-2", SECRET)).toThrow(
      BankSyncCryptoError,
    );
  });

  it("rejects tampered ciphertext/tags, short secrets and handles empty AMBIAL_BANK_SYNC_KEY fallback", () => {
    const encrypted = encryptCredentials(
      { token: "secret" },
      "comp-a",
      "starling",
      "conn-1",
      SECRET,
    );
    const bytes = Buffer.from(encrypted.ciphertext, "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    const tampered = { ...encrypted, ciphertext: bytes.toString("base64url") };
    expect(() => decryptCredentials(tampered, "comp-a", "starling", "conn-1", SECRET)).toThrow(
      BankSyncCryptoError,
    );
    const truncatedTag = { ...encrypted, tag: Buffer.alloc(8).toString("base64url") };
    expect(() => decryptCredentials(truncatedTag, "comp-a", "starling", "conn-1", SECRET)).toThrow(
      BankSyncCryptoError,
    );
    expect(() =>
      encryptCredentials({ token: "secret" }, "comp-a", "starling", "conn-1", "short"),
    ).toThrow(BankSyncCryptoError);

    const prevKey = process.env.AMBIAL_BANK_SYNC_KEY;
    const prevSecret = process.env.AMBIAL_SECRET;
    try {
      process.env.AMBIAL_BANK_SYNC_KEY = "";
      process.env.AMBIAL_SECRET = SECRET;
      const envEnc = encryptCredentials({ token: "env-tok" }, "comp-a", "starling", "conn-1");
      expect(decryptCredentials<{ token: string }>(envEnc, "comp-a", "starling", "conn-1")).toEqual(
        {
          token: "env-tok",
        },
      );
    } finally {
      if (prevKey === undefined) delete process.env.AMBIAL_BANK_SYNC_KEY;
      else process.env.AMBIAL_BANK_SYNC_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.AMBIAL_SECRET;
      else process.env.AMBIAL_SECRET = prevSecret;
    }
  });
});

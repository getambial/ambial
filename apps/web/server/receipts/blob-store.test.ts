import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildS3ObjectUrl,
  createS3BlobStore,
  parseS3ConfigFromEnv,
  readStoredReceiptBytes,
  receiptStorageKey,
  signS3Request,
} from "./blob-store";

describe("receipt S3/R2 blob storage", () => {
  it("falls back to null (PostgreSQL storage) when AMBIAL_S3_BUCKET is unset", () => {
    expect(parseS3ConfigFromEnv({})).toBeNull();
    expect(parseS3ConfigFromEnv({ AMBIAL_S3_BUCKET: "   " })).toBeNull();
  });

  it("throws loudly when bucket is set without credentials", () => {
    expect(() => parseS3ConfigFromEnv({ AMBIAL_S3_BUCKET: "ambial-receipts" })).toThrow(
      /AMBIAL_S3_ACCESS_KEY_ID/,
    );
  });

  it("defaults R2/custom endpoints to region=auto and path-style URLs", () => {
    const config = parseS3ConfigFromEnv({
      AMBIAL_S3_BUCKET: "ambial-receipts",
      AMBIAL_S3_ACCESS_KEY_ID: "key",
      AMBIAL_S3_SECRET_ACCESS_KEY: "secret",
      AMBIAL_S3_ENDPOINT: "https://acct123.r2.cloudflarestorage.com",
    });
    expect(config).toEqual({
      bucket: "ambial-receipts",
      accessKeyId: "key",
      secretAccessKey: "secret",
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      region: "auto",
      forcePathStyle: true,
      prefix: "receipts",
    });
    if (!config) throw new Error("Expected S3 config");
    const url = buildS3ObjectUrl(config, receiptStorageKey("co-1", "abc123", config.prefix));
    expect(url.toString()).toBe(
      "https://acct123.r2.cloudflarestorage.com/ambial-receipts/receipts/co-1/abc123",
    );
  });

  it("uses virtual-hosted URLs for standard AWS S3", () => {
    const config = parseS3ConfigFromEnv({
      AMBIAL_S3_BUCKET: "ambial-receipts",
      AMBIAL_S3_ACCESS_KEY_ID: "key",
      AMBIAL_S3_SECRET_ACCESS_KEY: "secret",
      AMBIAL_S3_REGION: "eu-west-2",
    });
    if (!config) throw new Error("Expected S3 config");
    expect(config.forcePathStyle).toBe(false);
    const url = buildS3ObjectUrl(config, "receipts/co-1/abc123");
    expect(url.toString()).toBe(
      "https://ambial-receipts.s3.eu-west-2.amazonaws.com/receipts/co-1/abc123",
    );
  });

  it("matches the official AWS S3 SigV4 GET Object test vector", () => {
    const headers = signS3Request({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      extraHeaders: { range: "bytes=0-9" },
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("uploads and downloads via fetch and verifies SHA-256 integrity on read", async () => {
    const objects = new Map<string, Buffer>();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") {
        objects.set(url, Buffer.from(init.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      const data = objects.get(url);
      if (!data) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(data), { status: 200 });
    });

    const store = createS3BlobStore(
      {
        bucket: "receipts-bucket",
        accessKeyId: "key",
        secretAccessKey: "secret",
        endpoint: "https://r2.example.test",
        region: "auto",
        forcePathStyle: true,
        prefix: "receipts",
      },
      fetchMock as typeof fetch,
    );

    const payload = Buffer.from("%PDF-1.4\nhello\n%%EOF");
    const hash = createHash("sha256").update(payload).digest("hex");
    const key = receiptStorageKey("co-1", hash, store.prefix);

    await store.put(key, payload, "application/pdf", hash);
    const read = await readStoredReceiptBytes(
      { file_bytes: null, storage_key: key, file_hash: hash },
      store,
    );
    expect(read).toEqual(payload);

    // Corrupted object triggers integrity failure.
    objects.set(`https://r2.example.test/receipts-bucket/${key}`, Buffer.from("tampered"));
    await expect(
      readStoredReceiptBytes({ file_bytes: null, storage_key: key, file_hash: hash }, store),
    ).rejects.toMatchObject({ code: "conflict" });

    // Missing S3 config on an object-stored row fails clearly.
    await expect(
      readStoredReceiptBytes({ file_bytes: null, storage_key: key, file_hash: hash }, null),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

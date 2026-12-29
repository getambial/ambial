import { createHash, createHmac } from "node:crypto";
import { t } from "@/i18n/server";
import { ReceiptError } from "./receipt-error";

export type ReceiptBlobStore = {
  prefix: string;
  put(key: string, bytes: Buffer, contentType: string, sha256Hex: string): Promise<void>;
  get(key: string): Promise<Buffer>;
};

export type S3BlobStoreConfig = {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  region: string;
  forcePathStyle: boolean;
  prefix: string;
};

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeUriSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeUriSegment(segment))
    .join("/");
}

export function receiptStorageKey(
  companyId: string,
  fileHash: string,
  prefix = "receipts",
): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `${cleanPrefix}/${companyId}/${fileHash}` : `${companyId}/${fileHash}`;
}

export function buildS3ObjectUrl(config: S3BlobStoreConfig, key: string): URL {
  const encodedKey = encodePath(key.replace(/^\/+/, ""));
  if (config.endpoint) {
    const base = new URL(config.endpoint);
    const basePath = base.pathname.replace(/\/+$/, "");
    if (config.forcePathStyle) {
      base.pathname = `${basePath}/${encodeUriSegment(config.bucket)}/${encodedKey}`;
    } else {
      base.hostname = `${config.bucket}.${base.hostname}`;
      base.pathname = `${basePath}/${encodedKey}`;
    }
    return base;
  }
  if (config.forcePathStyle) {
    return new URL(
      `https://s3.${config.region}.amazonaws.com/${encodeUriSegment(config.bucket)}/${encodedKey}`,
    );
  }
  return new URL(`https://${config.bucket}.s3.${config.region}.amazonaws.com/${encodedKey}`);
}

export function signS3Request(params: {
  method: "GET" | "PUT";
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now
    .toISOString()
    .replace(/[:-]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);
  const host = params.url.host;

  const headerEntries: [string, string][] = [
    ["host", host],
    ["x-amz-content-sha256", params.payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (params.contentType) {
    headerEntries.push(["content-type", params.contentType]);
  }
  if (params.extraHeaders) {
    for (const [key, value] of Object.entries(params.extraHeaders)) {
      headerEntries.push([key.toLowerCase(), value]);
    }
  }
  headerEntries.sort(([a], [b]) => a.localeCompare(b));

  const canonicalHeaders = `${headerEntries.map(([k, v]) => `${k}:${v.trim()}`).join("\n")}\n`;
  const signedHeaders = headerEntries.map(([k]) => k).join(";");
  const canonicalRequest = [
    params.method,
    params.url.pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, params.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": params.payloadHash,
    "x-amz-date": amzDate,
  };
  if (params.contentType) {
    headers["content-type"] = params.contentType;
  }
  return headers;
}

export function createS3BlobStore(
  config: S3BlobStoreConfig,
  fetchImpl: typeof fetch = fetch,
): ReceiptBlobStore {
  return {
    prefix: config.prefix,
    async put(key, bytes, contentType, payloadHash) {
      const url = buildS3ObjectUrl(config, key);
      const headers = signS3Request({
        method: "PUT",
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        payloadHash,
        contentType,
      });
      const response = await fetchImpl(url, {
        method: "PUT",
        headers,
        body: new Uint8Array(bytes),
      });
      if (!response.ok) {
        throw new Error(`S3 PUT ${key} failed with status ${response.status}`);
      }
    },
    async get(key) {
      const url = buildS3ObjectUrl(config, key);
      const headers = signS3Request({
        method: "GET",
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        payloadHash: EMPTY_SHA256,
      });
      const response = await fetchImpl(url, { method: "GET", headers });
      if (!response.ok) {
        throw new Error(`S3 GET ${key} failed with status ${response.status}`);
      }
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

export function parseS3ConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): S3BlobStoreConfig | null {
  const bucket = env.AMBIAL_S3_BUCKET?.trim();
  if (!bucket) return null;

  const accessKeyId = env.AMBIAL_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AMBIAL_S3_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "AMBIAL_S3_BUCKET is set, so AMBIAL_S3_ACCESS_KEY_ID and AMBIAL_S3_SECRET_ACCESS_KEY must also be configured.",
    );
  }

  const endpoint = env.AMBIAL_S3_ENDPOINT?.trim() || undefined;
  const region = env.AMBIAL_S3_REGION?.trim() || (endpoint ? "auto" : "us-east-1");
  const forcePathStyleRaw = env.AMBIAL_S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    forcePathStyleRaw === "true" ? true : forcePathStyleRaw === "false" ? false : Boolean(endpoint);
  const prefix = env.AMBIAL_S3_PREFIX?.trim() || "receipts";

  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region,
    forcePathStyle,
    prefix,
  };
}

export function getReceiptBlobStore(
  env: Record<string, string | undefined> = process.env,
): ReceiptBlobStore | null {
  const config = parseS3ConfigFromEnv(env);
  return config ? createS3BlobStore(config) : null;
}

export async function readStoredReceiptBytes(
  row: { file_bytes: Buffer | null; storage_key: string | null; file_hash: string },
  blobStore: ReceiptBlobStore | null,
): Promise<Buffer> {
  if (row.file_bytes) return row.file_bytes;
  if (!row.storage_key || !blobStore) {
    throw new ReceiptError("conflict", t("server.receiptStorageUnavailable"));
  }
  const bytes = await blobStore.get(row.storage_key);
  if (sha256Hex(bytes) !== row.file_hash) {
    throw new ReceiptError("conflict", t("server.receiptIntegrityFailed"));
  }
  return bytes;
}

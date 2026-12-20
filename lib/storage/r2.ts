import { AwsClient } from "aws4fetch";

/**
 * Cloudflare R2 over the S3 API. Nothing here assumes Cloudflare beyond the
 * endpoint: any S3-compatible host works by changing R2_* in the env.
 *
 * The bucket is private. Objects are served through /api/media/<key>, which
 * keeps working on a VPS, a Workers deploy and local dev without CORS or a
 * public bucket ACL.
 */

export type StorageConfig = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
};

const globalForStorage = globalThis as unknown as { __cwmStorage?: AwsClient };

export function storageConfig(): StorageConfig | null {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;

  const endpoint =
    process.env.R2_ENDPOINT?.replace(/\/$/, "") ??
    `https://${accountId}.r2.cloudflarestorage.com`;

  return { accountId, accessKeyId, secretAccessKey, bucket, endpoint };
}

export function storageConfigured(): boolean {
  return storageConfig() !== null;
}

function client(config: StorageConfig): AwsClient {
  if (!globalForStorage.__cwmStorage) {
    globalForStorage.__cwmStorage = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: "s3",
      region: "auto",
    });
  }
  return globalForStorage.__cwmStorage;
}

function objectUrl(config: StorageConfig, key: string): string {
  const safeKey = key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `${config.endpoint}/${config.bucket}/${safeKey}`;
}

export async function putObject(input: {
  key: string;
  body: Uint8Array;
  contentType: string;
}): Promise<void> {
  const config = storageConfig();
  if (!config) throw new Error("R2 is not configured");

  const response = await client(config).fetch(objectUrl(config, input.key), {
    method: "PUT",
    // Uint8Array is a valid BodyInit at runtime; TS 5.9's ArrayBufferLike
    // generic does not line up with lib.dom's BodyInit, so narrow it here.
    body: input.body as unknown as BodyInit,
    headers: {
      "Content-Type": input.contentType,
      "Content-Length": String(input.body.byteLength),
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });

  if (!response.ok) {
    throw new Error(`R2 put failed: ${response.status} ${await response.text()}`);
  }
}

export async function getObject(key: string): Promise<Response | null> {
  const config = storageConfig();
  if (!config) return null;

  const response = await client(config).fetch(objectUrl(config, key), {
    method: "GET",
    headers: { "Cache-Control": "no-cache" },
  });

  if (response.status === 404) return null;
  return response;
}

export async function deleteObject(key: string): Promise<void> {
  const config = storageConfig();
  if (!config) throw new Error("R2 is not configured");

  const response = await client(config).fetch(objectUrl(config, key), {
    method: "DELETE",
  });
  // S3/R2 DELETE is idempotent: 204 for both an existing and a missing key.
  if (!response.ok && response.status !== 404) {
    throw new Error(`R2 delete failed: ${response.status}`);
  }
}

/**
 * Short-lived presigned PUT so the browser uploads bytes straight to R2.
 * The Next server never buffers the file, which keeps uploads under the
 * 4.5 MB Hobby request body limit for images up to 8 MB.
 */
export async function presignPut(
  key: string,
  input: { contentType: string; expiresSeconds?: number },
): Promise<{ uploadUrl: string; headers: Record<string, string>; expiresAt: string }> {
  const config = storageConfig();
  if (!config) throw new Error("R2 is not configured");

  const expiresSeconds = Math.max(30, Math.min(3600, input.expiresSeconds ?? 300));
  const base = objectUrl(config, key);
  const url = `${base}?X-Amz-Expires=${expiresSeconds}`;
  const headers = { "Content-Type": input.contentType };

  const signed = await client(config).sign(url, {
    method: "PUT",
    headers,
    aws: { signQuery: true },
  });

  return {
    uploadUrl: signed.url,
    headers,
    expiresAt: new Date(Date.now() + expiresSeconds * 1000).toISOString(),
  };
}

export type HeadResult = {
  exists: boolean;
  status: number;
  contentLength: number | null;
  contentType: string | null;
};

export async function headObject(key: string): Promise<HeadResult> {
  const config = storageConfig();
  if (!config) throw new Error("R2 is not configured");

  const response = await client(config).fetch(objectUrl(config, key), { method: "HEAD" });
  return {
    exists: response.ok,
    status: response.status,
    contentLength: response.headers.get("content-length")
      ? Number(response.headers.get("content-length"))
      : null,
    contentType: response.headers.get("content-type"),
  };
}

/** App-relative URL. Always works: the proxy streams from the private bucket. */
export function mediaUrl(key: string): string {
  return `/api/media/${key.split("/").map(encodeURIComponent).join("/")}`;
}

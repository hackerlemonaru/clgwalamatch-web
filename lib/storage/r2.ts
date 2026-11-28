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
  if (!config) return;

  await client(config).fetch(objectUrl(config, key), { method: "DELETE" });
}

/** App-relative URL. Always works: the proxy streams from the private bucket. */
export function mediaUrl(key: string): string {
  return `/api/media/${key.split("/").map(encodeURIComponent).join("/")}`;
}

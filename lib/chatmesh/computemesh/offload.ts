/**
 * B100 actual application job offload helpers.
 *
 * Only non-authoritative work with bounded payloads is sent to ComputeMesh.
 * Every result is checked locally (digest, decompression or artifact id)
 * before use, and every caller has a cloud/local fallback. Privacy-sensitive
 * plaintext or backup keys are never sent to the phone: backup checksum/store
 * receive already-encrypted bytes; ephemeral payloads are encrypted in transit
 * and never persisted in plaintext SQLite.
 */
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { type ComputeMeshClient, computeMeshClientFromEnv } from "./client";

export type OffloadOutcome<T> =
  | {
      used: true;
      value: T;
      taskId: string;
      totalMs: number;
      bytesIn: number;
      bytesOut?: number;
    }
  | { used: false; reason: string };

const MIN_OFFLOAD_BYTES = Math.max(
  1024,
  Number(process.env.COMPUTEMESH_MIN_OFFLOAD_BYTES ?? 64 * 1024) || 64 * 1024,
);
const MAX_RAW_BYTES = 1_400_000; // base64 + JSON stays under the 2 MiB protocol cap
const MAX_IMAGE_BYTES = 2_400_000; // stays under the 4 MiB image payload cap

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function chooseClient(client?: ComputeMeshClient | null): ComputeMeshClient | null {
  return client ?? computeMeshClientFromEnv();
}

async function ready(
  client: ComputeMeshClient | null,
): Promise<{ ok: true; client: ComputeMeshClient } | { ok: false; reason: string }> {
  if (!client) return { ok: false, reason: "offload_disabled_or_daemon_unconfigured" };
  const admission = await client.admitted();
  if (!admission.ok)
    return { ok: false, reason: admission.reason ?? "phone_not_admitted" };
  return { ok: true, client };
}

/** Offload a large enough buffer's checksum; verifies the returned digest locally. */
export async function offloadBackupChecksum(
  data: Buffer,
  options: { client?: ComputeMeshClient | null; minBytes?: number } = {},
): Promise<OffloadOutcome<string>> {
  if (data.length < (options.minBytes ?? MIN_OFFLOAD_BYTES)) {
    return { used: false, reason: "below_transport_breakeven" };
  }
  if (data.length > MAX_RAW_BYTES) return { used: false, reason: "payload_too_large" };
  const gate = await ready(chooseClient(options.client));
  if (!gate.ok) return { used: false, reason: gate.reason };
  const expected = sha256(data);
  try {
    const run = await gate.client.run<{ ok?: boolean; sha256?: string; bytes?: number }>({
      workload: "backup-checksum",
      payload: { dataBase64: data.toString("base64") },
      idempotencyKey: `checksum-${sha256(data).slice(0, 16)}-${randomUUID().slice(0, 8)}`,
      deadlineMs: 20_000,
    });
    if (
      run.result?.ok !== true ||
      run.result.sha256 !== expected ||
      run.result.bytes !== data.length
    ) {
      return { used: false, reason: "checksum_mismatch" };
    }
    return {
      used: true,
      value: expected,
      taskId: run.taskId,
      totalMs: run.totalMs,
      bytesIn: data.length,
    };
  } catch (error) {
    return {
      used: false,
      reason: error instanceof Error ? error.message.slice(0, 100) : "offload_failed",
    };
  }
}

/** Offload gzip compression and verify by decompressing the returned buffer. */
export async function offloadBackupCompress(
  data: Buffer,
  options: { client?: ComputeMeshClient | null; minBytes?: number } = {},
): Promise<OffloadOutcome<Buffer>> {
  if (data.length < (options.minBytes ?? MIN_OFFLOAD_BYTES)) {
    return { used: false, reason: "below_transport_breakeven" };
  }
  if (data.length > MAX_RAW_BYTES) return { used: false, reason: "payload_too_large" };
  const gate = await ready(chooseClient(options.client));
  if (!gate.ok) return { used: false, reason: gate.reason };
  const expected = sha256(data);
  try {
    const run = await gate.client.run<{
      ok?: boolean;
      dataBase64?: string;
      sha256?: string;
      compressedBytes?: number;
    }>({
      workload: "backup-compress",
      payload: { dataBase64: data.toString("base64") },
      idempotencyKey: `compress-${expected.slice(0, 16)}-${randomUUID().slice(0, 8)}`,
      deadlineMs: 30_000,
    });
    if (run.result?.ok !== true || typeof run.result.dataBase64 !== "string") {
      return { used: false, reason: "compress_bad_result" };
    }
    const compressed = Buffer.from(run.result.dataBase64, "base64");
    if (run.result.sha256 !== sha256(compressed)) {
      return { used: false, reason: "compress_digest_mismatch" };
    }
    let restored: Buffer;
    try {
      restored = gunzipSync(compressed, { maxOutputLength: data.length + 1024 });
    } catch {
      return { used: false, reason: "compress_verify_failed" };
    }
    if (!restored.equals(data))
      return { used: false, reason: "compress_roundtrip_mismatch" };
    return {
      used: true,
      value: compressed,
      taskId: run.taskId,
      totalMs: run.totalMs,
      bytesIn: data.length,
      bytesOut: compressed.length,
    };
  } catch (error) {
    return {
      used: false,
      reason: error instanceof Error ? error.message.slice(0, 100) : "offload_failed",
    };
  }
}

/** Optional image resize offload for the chat upload route. Falls back locally. */
export async function offloadImageResize(
  data: Buffer,
  input: {
    maxDimension?: number;
    quality?: number;
    client?: ComputeMeshClient | null;
  } = {},
): Promise<
  OffloadOutcome<{ bytes: Buffer; sha256: string; width: number; height: number }>
> {
  if (data.length < MIN_OFFLOAD_BYTES)
    return { used: false, reason: "below_transport_breakeven" };
  if (data.length > MAX_IMAGE_BYTES) return { used: false, reason: "payload_too_large" };
  const gate = await ready(chooseClient(input.client));
  if (!gate.ok) return { used: false, reason: gate.reason };
  try {
    const run = await gate.client.run<{
      ok?: boolean;
      dataBase64?: string;
      sha256?: string;
      width?: number;
      height?: number;
      bytes?: number;
    }>({
      workload: "image-process",
      payload: {
        dataBase64: data.toString("base64"),
        maxDimension: Math.min(2048, Math.max(64, input.maxDimension ?? 1280)),
        quality: Math.min(95, Math.max(40, input.quality ?? 82)),
      },
      idempotencyKey: `image-${sha256(data).slice(0, 16)}-${randomUUID().slice(0, 8)}`,
      deadlineMs: 30_000,
    });
    if (run.result?.ok !== true || typeof run.result.dataBase64 !== "string") {
      return { used: false, reason: "image_bad_result" };
    }
    const processed = Buffer.from(run.result.dataBase64, "base64");
    if (run.result.sha256 !== sha256(processed)) {
      return { used: false, reason: "image_digest_mismatch" };
    }
    const maxDim = Math.min(2048, Math.max(64, input.maxDimension ?? 1280));
    if (
      processed.length === 0 ||
      processed.length > 1024 * 1024 ||
      !run.result.width ||
      !run.result.height ||
      Math.max(run.result.width, run.result.height) > Math.min(maxDim, 1024)
    ) {
      return { used: false, reason: "image_dimensions_invalid" };
    }
    return {
      used: true,
      value: {
        bytes: processed,
        sha256: sha256(processed),
        width: run.result.width,
        height: run.result.height,
      },
      taskId: run.taskId,
      totalMs: run.totalMs,
      bytesIn: data.length,
      bytesOut: processed.length,
    };
  } catch (error) {
    return {
      used: false,
      reason: error instanceof Error ? error.message.slice(0, 100) : "offload_failed",
    };
  }
}

/** Store an already-encrypted recovery artifact in the phone's bounded cache. */
export async function offloadRecoveryArtifact(
  encryptedArtifact: Buffer,
  options: { client?: ComputeMeshClient | null } = {},
): Promise<
  OffloadOutcome<{ artifactId: string; reused: boolean; integrityVerified?: boolean }>
> {
  if (encryptedArtifact.length === 0 || encryptedArtifact.length > 2_400_000) {
    return { used: false, reason: "artifact_size_out_of_bounds" };
  }
  const gate = await ready(chooseClient(options.client));
  if (!gate.ok) return { used: false, reason: gate.reason };
  const digest = sha256(encryptedArtifact);
  try {
    const run = await gate.client.run<{
      ok?: boolean;
      artifactId?: string;
      sha256?: string;
      reused?: boolean;
      integrityVerified?: boolean;
    }>({
      workload: "backup-store",
      payload: { dataBase64: encryptedArtifact.toString("base64") },
      idempotencyKey: `artifact-${digest.slice(0, 24)}`,
      deadlineMs: 30_000,
    });
    if (
      run.result?.ok !== true ||
      run.result.artifactId !== digest ||
      run.result.sha256 !== digest
    ) {
      return { used: false, reason: "artifact_digest_mismatch" };
    }
    return {
      used: true,
      value: {
        artifactId: digest,
        reused: Boolean(run.result.reused),
        integrityVerified: Boolean(run.result.integrityVerified),
      },
      taskId: run.taskId,
      totalMs: run.totalMs,
      bytesIn: encryptedArtifact.length,
      bytesOut: encryptedArtifact.length,
    };
  } catch (error) {
    return {
      used: false,
      reason: error instanceof Error ? error.message.slice(0, 100) : "offload_failed",
    };
  }
}

export const OFFLOAD_LIMITS = { MIN_OFFLOAD_BYTES, MAX_RAW_BYTES, MAX_IMAGE_BYTES };

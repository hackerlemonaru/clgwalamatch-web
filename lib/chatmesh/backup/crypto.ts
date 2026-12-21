import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

/**
 * Encrypted backup envelope.
 *
 * Format: "CWM1" magic (4 bytes) | AES-256-GCM IV (12) | auth tag (16) | ciphertext.
 * The magic is authenticated as AAD, so a wrong key or corrupted file fails
 * decryption instead of restoring garbage.
 */

const MAGIC = Buffer.from("CWM1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function backupEncryptionKey(
  env: Record<string, string | undefined> = process.env,
): Buffer {
  const raw = env.CHAT_BACKUP_ENCRYPTION_KEY;
  if (!raw) throw new Error("CHAT_BACKUP_ENCRYPTION_KEY is not configured");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("CHAT_BACKUP_ENCRYPTION_KEY must be base64 of 32 bytes");
  }
  return key;
}

export function encryptBackup(plain: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error("backup key must be 32 bytes");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(MAGIC);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

export function decryptBackup(payload: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error("backup key must be 32 bytes");
  if (payload.length < MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new Error("backup file is truncated");
  }
  if (!payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("not a ChatMesh backup envelope");
  }
  const iv = payload.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const tag = payload.subarray(
    MAGIC.length + IV_BYTES,
    MAGIC.length + IV_BYTES + TAG_BYTES,
  );
  const ciphertext = payload.subarray(MAGIC.length + IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/* --------------------- streaming envelope (CWM2, B61) --------------------- */

const MAGIC2 = Buffer.from("CWM2", "ascii");
const STREAM_CHUNK_BYTES = 64 * 1024;

export const STREAMING_MAGIC = MAGIC2;

export function isStreamingEnvelope(head: Buffer): boolean {
  return head.length >= MAGIC2.length && head.subarray(0, MAGIC2.length).equals(MAGIC2);
}

function chunkAad(base: Buffer, counter: number, final: boolean): Buffer {
  const out = Buffer.alloc(MAGIC2.length + base.length + 4 + 1);
  MAGIC2.copy(out, 0);
  base.copy(out, MAGIC2.length);
  out.writeUInt32BE(counter, MAGIC2.length + base.length);
  out[MAGIC2.length + base.length + 4] = final ? 1 : 0;
  return out;
}

/**
 * Streaming AES-256-GCM encryptor with bounded memory (one chunk at a time).
 *
 * Format: "CWM2" | 8-byte random base | chunks. Each chunk is
 * [4-byte ciphertext length][1-byte final flag][4-byte counter][16-byte tag]
 * [ciphertext]. Nonce = base || counter. AAD = magic || base || counter || flag,
 * so reordering, truncation or chunk substitution fails authentication.
 */
export function createBackupEncryptStream(key: Buffer): Transform {
  if (key.length !== 32) throw new Error("backup key must be 32 bytes");
  const base = randomBytes(8);
  let headerSent = false;
  let counter = 0;
  let buffered: Buffer[] = [];
  let bufferedBytes = 0;

  const sendHeader = (stream: Transform) => {
    if (headerSent) return;
    headerSent = true;
    stream.push(Buffer.concat([MAGIC2, base]));
  };
  const emitChunk = (stream: Transform, final: boolean, chunk: Buffer) => {
    sendHeader(stream);
    const nonce = Buffer.alloc(12);
    base.copy(nonce, 0);
    nonce.writeUInt32BE(counter, 8);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(chunkAad(base, counter, final));
    const ciphertext = Buffer.concat([cipher.update(chunk), cipher.final()]);
    const tag = cipher.getAuthTag();
    const head = Buffer.alloc(4 + 1 + 4 + 16);
    head.writeUInt32BE(ciphertext.length, 0);
    head[4] = final ? 1 : 0;
    head.writeUInt32BE(counter, 5);
    tag.copy(head, 9);
    stream.push(head);
    if (ciphertext.length > 0) stream.push(ciphertext);
    counter += 1;
  };

  return new Transform({
    transform(
      chunk: Buffer | string,
      _encoding: BufferEncoding,
      callback: TransformCallback,
    ) {
      buffered.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      bufferedBytes += buffered.length ? (buffered[buffered.length - 1]!.length ?? 0) : 0;
      bufferedBytes = buffered.reduce((sum, item) => sum + item.length, 0);
      while (bufferedBytes >= STREAM_CHUNK_BYTES) {
        const merged = Buffer.concat(buffered, bufferedBytes);
        const take = merged.subarray(0, STREAM_CHUNK_BYTES);
        const rest = merged.subarray(STREAM_CHUNK_BYTES);
        emitChunk(this, false, take);
        buffered = rest.length > 0 ? [rest] : [];
        bufferedBytes = rest.length;
      }
      callback();
    },
    flush(callback: TransformCallback) {
      const finalChunk =
        buffered.length > 0 ? Buffer.concat(buffered, bufferedBytes) : Buffer.alloc(0);
      emitChunk(this, true, finalChunk);
      buffered = [];
      bufferedBytes = 0;
      callback();
    },
  });
}

/** Streaming AES-256-GCM decryptor matching `createBackupEncryptStream`. */
export function createBackupDecryptStream(key: Buffer): Transform {
  if (key.length !== 32) throw new Error("backup key must be 32 bytes");
  let base: Buffer | null = null;
  let pending = Buffer.alloc(0);
  let sawFinal = false;
  const HEADER = MAGIC2.length + 8;
  const CHUNK_HEADER = 4 + 1 + 4 + 16;

  return new Transform({
    transform(
      chunk: Buffer | string,
      _encoding: BufferEncoding,
      callback: TransformCallback,
    ) {
      try {
        pending = Buffer.concat([
          pending,
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
        ]);
        if (base === null) {
          if (pending.length < HEADER) return callback();
          if (!isStreamingEnvelope(pending))
            throw new Error("not a ChatMesh streaming backup envelope");
          base = pending.subarray(MAGIC2.length, HEADER);
          pending = pending.subarray(HEADER);
        }
        for (;;) {
          if (pending.length < CHUNK_HEADER) break;
          const len = pending.readUInt32BE(0);
          if (len > 64 * 1024 * 1024) throw new Error("backup chunk exceeds bound");
          if (pending.length < CHUNK_HEADER + len) break;
          const final = pending[4] === 1;
          const counter = pending.readUInt32BE(5);
          const tag = pending.subarray(9, 25);
          const ciphertext = pending.subarray(CHUNK_HEADER, CHUNK_HEADER + len);
          pending = pending.subarray(CHUNK_HEADER + len);
          if (sawFinal) throw new Error("backup has trailing data after final chunk");
          const nonce = Buffer.alloc(12);
          base.copy(nonce, 0);
          nonce.writeUInt32BE(counter, 8);
          const decipher = createDecipheriv("aes-256-gcm", key, nonce);
          decipher.setAAD(chunkAad(base, counter, final));
          decipher.setAuthTag(tag);
          const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
          if (plain.length > 0) this.push(plain);
          if (final) sawFinal = true;
        }
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback: TransformCallback) {
      if (base === null || !sawFinal) {
        callback(new Error("backup envelope is truncated (missing final chunk)"));
        return;
      }
      if (pending.length > 0) {
        callback(new Error("backup envelope has trailing bytes"));
        return;
      }
      callback();
    },
  });
}

export function sha256HexOfBuffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

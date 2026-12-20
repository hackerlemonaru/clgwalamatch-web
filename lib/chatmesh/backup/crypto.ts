import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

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

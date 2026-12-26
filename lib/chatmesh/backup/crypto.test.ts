import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  STREAMING_MAGIC,
  createBackupDecryptStream,
  createBackupEncryptStream,
  decryptBackup,
  encryptBackup,
  isStreamingEnvelope,
  sha256Hex,
} from "./crypto";
import {
  LocalDirTarget,
  assertBackupDiskSpace,
  isSchemaCompatible,
  parseDump,
  restoreEncryptedStream,
} from "@/scripts/chatmesh/backup-lib";
import {
  backupDateFromKey,
  selectCheckpointDeletions,
  selectDailyDeletions,
} from "./retention";

async function encryptStream(plain: Buffer, key: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const enc = createBackupEncryptStream(key);
  const collect = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  await pipeline(Readable.from(plain), enc, collect);
  return Buffer.concat(chunks);
}

async function decryptStream(encrypted: Buffer, key: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const collect = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  await pipeline(Readable.from([encrypted]), createBackupDecryptStream(key), collect);
  return Buffer.concat(chunks);
}

function fakeRestoreSql() {
  const inserted: { table: string; rows: number }[] = [];
  return {
    inserted,
    sql: {
      begin: async (fn: (tx: unknown) => Promise<void>) => {
        const tx = {
          unsafe: async (query: string) => {
            void query;
            return [];
          },
          // Tagged template calls (schema/table lookups) are not reached for
          // the minimal manifests used in these unit tests.
        };
        await fn(tx);
      },
    } as never,
  };
}

describe("streaming backup crypto (AES-256-GCM chunked CWM2, B61)", () => {
  const key = randomBytes(32);

  it("round-trips small and large streaming input with bounded chunks", async () => {
    const small = Buffer.from("streaming hello\n".repeat(30));
    const encryptedSmall = await encryptStream(small, key);
    expect(isStreamingEnvelope(encryptedSmall)).toBe(true);
    expect(encryptedSmall.subarray(0, 4).equals(STREAMING_MAGIC)).toBe(true);
    expect(await decryptStream(encryptedSmall, key)).toEqual(small);

    const large = randomBytes(5 * 1024 * 1024 + 123);
    const encryptedLarge = await encryptStream(large, key);
    expect(encryptedLarge.length).toBeGreaterThan(large.length);
    // CWM2 has 64 KiB chunks; 5 MiB must be many independently authenticated chunks.
    expect(encryptedLarge.length).toBeGreaterThan(64 * 1024 * 10);
    const decrypted = await decryptStream(encryptedLarge, key);
    expect(sha256Hex(decrypted)).toBe(sha256Hex(large));
  });

  it("handles an empty payload and round-trips the legacy CWM1 envelope", async () => {
    const emptyStream = await encryptStream(Buffer.alloc(0), key);
    expect(await decryptStream(emptyStream, key)).toEqual(Buffer.alloc(0));
    const raw = Buffer.from("legacy payload");
    expect(decryptBackup(encryptBackup(raw, key), key)).toEqual(raw);
  });

  it("rejects the wrong encryption key for CWM1 and CWM2", async () => {
    const plain = Buffer.from("sensitive backup bytes");
    expect(() => decryptBackup(encryptBackup(plain, key), randomBytes(32))).toThrow();
    const encrypted = await encryptStream(plain, key);
    await expect(decryptStream(encrypted, randomBytes(32))).rejects.toThrow();
  });

  it("rejects corrupted ciphertext and corrupted headers/tags", async () => {
    const plain = randomBytes(200_000);
    const encrypted = await encryptStream(plain, key);

    const flippedCipher = Buffer.from(encrypted);
    flippedCipher[encrypted.length - 10] = flippedCipher[encrypted.length - 10]! ^ 0x01;
    await expect(decryptStream(flippedCipher, key)).rejects.toThrow();

    const flippedTag = Buffer.from(encrypted);
    flippedTag[30] = flippedTag[30]! ^ 0xff;
    await expect(decryptStream(flippedTag, key)).rejects.toThrow();

    const badMagic = Buffer.from(encrypted);
    badMagic[0] = 0x00;
    await expect(decryptStream(badMagic, key)).rejects.toThrow(/envelope/);

    const legacy = encryptBackup(Buffer.from("legacy"), key);
    const tamperedLegacy = Buffer.from(legacy);
    tamperedLegacy[tamperedLegacy.length - 1] =
      tamperedLegacy[tamperedLegacy.length - 1]! ^ 0x10;
    expect(() => decryptBackup(tamperedLegacy, key)).toThrow();
  });

  it("rejects truncated and trailing-data streams (including interrupted backup output)", async () => {
    const plain = randomBytes(300_000);
    const encrypted = await encryptStream(plain, key);
    // Truncate the last chunk.
    await expect(
      decryptStream(encrypted.subarray(0, encrypted.length - 5), key),
    ).rejects.toThrow(/truncated/);
    // Truncate mid-chunk.
    await expect(decryptStream(encrypted.subarray(0, 5000), key)).rejects.toThrow(
      /truncated/,
    );
    // Append trailing bytes after the final chunk.
    await expect(
      decryptStream(Buffer.concat([encrypted, Buffer.from("extra")]), key),
    ).rejects.toThrow(/trailing/);
    // A header-only stream has no final chunk.
    await expect(decryptStream(encrypted.subarray(0, 12), key)).rejects.toThrow(
      /truncated/,
    );
    // Non-envelope bytes.
    await expect(decryptStream(Buffer.from("not-a-backup"), key)).rejects.toThrow(
      /envelope/,
    );
    // Legacy CWM1 truncation and foreign magic.
    const legacy = encryptBackup(plain, key);
    expect(() => decryptBackup(legacy.subarray(0, 20), key)).toThrow(/truncated/);
    expect(() => decryptBackup(Buffer.from("NOPE" + "x".repeat(40)), key)).toThrow(
      /envelope/,
    );
  });

  it("propagates a failure mid-encryption (simulated interrupted backup)", async () => {
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(70_000, 7));
      },
    });
    let chunks = 0;
    source.on("data", () => {
      chunks += 1;
      if (chunks > 3) source.destroy(new Error("simulated source interruption"));
    });
    await expect(
      pipeline(
        source,
        createBackupEncryptStream(key),
        new Transform({
          transform(_c, _e, cb) {
            cb();
          },
        }),
      ),
    ).rejects.toThrow(/simulated source interruption/);
  });

  it("interrupted backup leaves no partial artifact and no .part file (LocalDirTarget)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cwm-backup-test-"));
    try {
      const target = new LocalDirTarget(dir);
      const keyName = "backups/chatmesh/daily/2026-12-21/cwm-daily-test.cwm.enc";
      let sent = 0;
      const broken = new Readable({
        read() {
          sent += 1;
          if (sent > 2) {
            this.destroy(new Error("ENOSPC: no space left on device (simulated)"));
            return;
          }
          this.push(Buffer.alloc(1024, 3));
        },
      });
      await expect(target.putStream(keyName, broken)).rejects.toThrow(/ENOSPC/);
      expect(await target.get(keyName)).toBeNull();
      const entries = await readdir(path.dirname(path.join(dir, keyName))).catch(
        () => [],
      );
      expect(entries.filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("disk exhaustion guard aborts before writing and retention prunes safely", () => {
    expect(() => assertBackupDiskSpace(100 * 1024 * 1024, 512)).toThrow(/below 512 MiB/);
    expect(() => assertBackupDiskSpace(40 * 1024 * 1024, 10)).toThrow(/below 64 MiB/);
    expect(() => assertBackupDiskSpace(1024 * 1024 * 1024, 512)).not.toThrow();
    expect(() => assertBackupDiskSpace(Number.NaN, 512)).not.toThrow();

    // Retention: newest 7 daily + 4 weekly; checkpoints older than 48h pruned.
    const now = new Date("2026-12-21T12:00:00Z");
    const daily = Array.from({ length: 40 }, (_, i) => {
      const date = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      return { key: `backups/chatmesh/daily/${date}/cwm-daily-${date}.cwm.enc`, date };
    });
    const deletions = selectDailyDeletions(daily, { dailyKeep: 7, weeklyKeep: 4 });
    expect(deletions.length).toBeGreaterThan(0);
    expect(deletions.some((key) => key.includes(daily[0]!.date))).toBe(false);
    expect(backupDateFromKey(deletions[0]!)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const checkpointDeletions = selectCheckpointDeletions(
      [
        {
          key: "checkpoints/old",
          date: "2026-12-18",
          uploadedAt: new Date(now.getTime() - 72 * 3600_000),
        },
        {
          key: "checkpoints/new",
          date: "2026-12-21",
          uploadedAt: new Date(now.getTime() - 1 * 3600_000),
        },
      ],
      now,
      48,
    );
    expect(checkpointDeletions).toEqual(["checkpoints/old"]);
  });

  it("rejects unsupported dump formats and incompatible schema versions", async () => {
    const manifest = {
      format: "chatmesh-backup",
      version: 1,
      kind: "daily",
      createdAt: "2026-12-21T00:00:00.000Z",
      schemaVersion: 18,
      tables: [],
      checksums: {},
      watermarks: {},
      totalRows: 0,
      encryption: "AES-256-GCM",
    };
    const header = {
      format: "chatmesh-dump",
      version: 1,
      kind: "daily",
      createdAt: "2026-12-21T00:00:00.000Z",
    };
    const valid = gzipSync(
      Buffer.from(
        `${JSON.stringify(header)}\n${JSON.stringify({ _manifest: manifest })}\n`,
      ),
    );
    expect(parseDump(valid).manifest.schemaVersion).toBe(18);
    const badFormat = gzipSync(
      Buffer.from(
        `${JSON.stringify({ ...header, format: "other" })}\n${JSON.stringify({ _manifest: manifest })}\n`,
      ),
    );
    expect(() => parseDump(badFormat)).toThrow(/unsupported dump format/);
    const badVersion = gzipSync(
      Buffer.from(
        `${JSON.stringify({ ...header, version: 2 })}\n${JSON.stringify({ _manifest: manifest })}\n`,
      ),
    );
    expect(() => parseDump(badVersion)).toThrow(/unsupported dump format/);
    expect(() => parseDump(gzipSync(Buffer.from(`${JSON.stringify(header)}\n`)))).toThrow(
      /empty|manifest missing/,
    );

    // Schema compatibility: target must have at least the backup migration.
    expect(isSchemaCompatible(18, 18)).toBe(true);
    expect(isSchemaCompatible(18, 19)).toBe(true);
    expect(isSchemaCompatible(18, 17)).toBe(false);
    expect(isSchemaCompatible(18, null)).toBe(false);
    expect(isSchemaCompatible(undefined, null)).toBe(true);

    // A checkpoint manifest is never accepted as a restorable artifact.
    const checkpoint = { ...manifest, kind: "checkpoint" };
    const checkpointDump = gzipSync(
      Buffer.from(
        `${JSON.stringify({ ...header, kind: "checkpoint" })}\n${JSON.stringify({ _manifest: checkpoint })}\n`,
      ),
    );
    const encryptedCheckpoint = await encryptStream(checkpointDump, key);
    const fake = fakeRestoreSql();
    await expect(
      restoreEncryptedStream({
        encrypted: Readable.from([encryptedCheckpoint]),
        key,
        targetSql: fake.sql,
      }),
    ).rejects.toThrow(/requires a daily backup artifact/);
  });

  it("rejects a daily dump whose GCM tag is cut off before restore completes", async () => {
    const manifest = {
      format: "chatmesh-backup",
      version: 1,
      kind: "daily",
      createdAt: "2026-12-21T00:00:00.000Z",
      schemaVersion: 18,
      tables: [],
      checksums: {},
      watermarks: {},
      totalRows: 0,
      encryption: "AES-256-GCM",
    };
    const dump = gzipSync(
      Buffer.from(
        `${JSON.stringify({ format: "chatmesh-dump", version: 1, kind: "daily", createdAt: "2026-12-21T00:00:00.000Z" })}\n${JSON.stringify({ _manifest: manifest })}\n`,
      ),
    );
    const encrypted = await encryptStream(dump, key);
    const fake = fakeRestoreSql();
    await expect(
      restoreEncryptedStream({
        encrypted: Readable.from([encrypted.subarray(0, encrypted.length - 4)]),
        key,
        targetSql: fake.sql,
      }),
    ).rejects.toThrow(/streaming restore failed/);
    // Sanity: a complete stream parses to the same manifest.
    expect(gunzipSync(await decryptStream(encrypted, key)).length).toBeGreaterThan(0);
  });
});

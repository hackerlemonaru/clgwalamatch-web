import { describe, expect, it } from "vitest";
import { poolSettings } from "./pool-config";
import {
  backupDateFromKey,
  isoWeekKey,
  selectCheckpointDeletions,
  selectDailyDeletions,
} from "@/lib/chatmesh/backup/retention";
import {
  backupEncryptionKey,
  decryptBackup,
  encryptBackup,
  sha256Hex,
} from "@/lib/chatmesh/backup/crypto";
import { randomBytes } from "node:crypto";

describe("database pool settings", () => {
  it("uses conservative defaults", () => {
    const settings = poolSettings({});
    expect(settings).toMatchObject({
      max: 5,
      idleTimeoutSeconds: 240,
      maxLifetimeSeconds: 1800,
      connectTimeoutSeconds: 15,
      statementTimeoutMs: 15000,
      idleInTransactionTimeoutMs: 30000,
    });
  });

  it("reads env overrides and clamps invalid values", () => {
    const custom = poolSettings({
      DATABASE_POOL_MAX: "8",
      DATABASE_STATEMENT_TIMEOUT_MS: "5000",
      DATABASE_POOL_IDLE_SECONDS: "not-a-number",
    });
    expect(custom.max).toBe(8);
    expect(custom.statementTimeoutMs).toBe(5000);
    expect(custom.idleTimeoutSeconds).toBe(240);

    const clamped = poolSettings({
      DATABASE_POOL_MAX: "9999",
      DATABASE_STATEMENT_TIMEOUT_MS: "1",
    });
    expect(clamped.max).toBe(50);
    expect(clamped.statementTimeoutMs).toBe(1000);
  });
});

describe("encrypted backup envelope", () => {
  const key = randomBytes(32);

  it("round-trips data and authenticates the envelope", () => {
    const plain = Buffer.from('{"hello":"world"}\n'.repeat(50));
    const encrypted = encryptBackup(plain, key);
    expect(encrypted.subarray(0, 4).toString("ascii")).toBe("CWM1");
    expect(encrypted.includes(Buffer.from("hello"))).toBe(false);
    expect(decryptBackup(encrypted, key).toString()).toBe(plain.toString());
    expect(sha256Hex(plain)).toHaveLength(64);
  });

  it("rejects wrong keys, truncation and foreign files", () => {
    const encrypted = encryptBackup(Buffer.from("secret payload"), key);
    expect(() => decryptBackup(encrypted, randomBytes(32))).toThrow();
    expect(() => decryptBackup(encrypted.subarray(0, 20), key)).toThrow("truncated");
    const tampered = Buffer.from(encrypted);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    expect(() => decryptBackup(tampered, key)).toThrow();
    expect(() => decryptBackup(Buffer.from("NOPE" + "x".repeat(40)), key)).toThrow(
      "not a ChatMesh backup",
    );
  });

  it("validates the configured key", () => {
    expect(() => backupEncryptionKey({})).toThrow("CHAT_BACKUP_ENCRYPTION_KEY");
    expect(() =>
      backupEncryptionKey({
        CHAT_BACKUP_ENCRYPTION_KEY: Buffer.from("short").toString("base64"),
      }),
    ).toThrow("32 bytes");
    const good = { CHAT_BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
    expect(backupEncryptionKey(good)).toHaveLength(32);
  });
});

describe("backup retention policy", () => {
  it("parses dates and ISO weeks", () => {
    expect(
      backupDateFromKey(
        "backups/chatmesh/daily/2026-12-20/cwm-daily-20261220T031500Z.cwm.enc",
      ),
    ).toBe("2026-12-20");
    expect(backupDateFromKey("backups/chatmesh/checkpoints/x")).toBeNull();
    expect(isoWeekKey("2026-01-01")).toBe("2026-W01");
    expect(isoWeekKey("2026-12-20")).toBe("2026-W51");
  });

  it("keeps 7 daily and 4 weekly backups and deletes the rest", () => {
    // 30 consecutive days ending 2026-12-20.
    const days: string[] = [];
    const end = new Date("2026-12-20T00:00:00Z");
    for (let i = 0; i < 30; i += 1) {
      const day = new Date(end.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      days.push(day);
    }
    const artifacts = days.map((date) => ({
      key: `backups/chatmesh/daily/${date}/cwm-daily-${date}.cwm.enc`,
      date,
    }));
    const deletions = selectDailyDeletions(artifacts, { dailyKeep: 7, weeklyKeep: 4 });
    const kept = artifacts.map((a) => a.key).filter((key) => !deletions.includes(key));

    // Newest 7 days are always kept.
    for (const date of days.slice(0, 7)) {
      expect(kept.some((key) => key.includes(`/${date}/`))).toBe(true);
    }
    // Plus at most 4 distinct older weeks.
    const olderKeptWeeks = new Set(
      kept
        .filter((key) => !days.slice(0, 7).some((date) => key.includes(`/${date}/`)))
        .map((key) => isoWeekKey(backupDateFromKey(key)!)),
    );
    expect(olderKeptWeeks.size).toBe(4);
    expect(kept).toHaveLength(11);
    expect(deletions).toHaveLength(artifacts.length - kept.length);
  });

  it("prunes recovery checkpoints older than 48 hours", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    const artifacts = [
      { key: "old-1", date: "2026-12-18", uploadedAt: new Date("2026-12-18T00:00:00Z") },
      { key: "recent", date: "2026-12-19", uploadedAt: new Date("2026-12-19T00:00:00Z") },
      { key: "new", date: "2026-12-20", uploadedAt: new Date("2026-12-20T11:45:00Z") },
    ];
    expect(selectCheckpointDeletions(artifacts, now, 48)).toEqual(["old-1"]);
  });
});

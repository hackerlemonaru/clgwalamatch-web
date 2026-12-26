/**
 * Backup retention: 7 daily + 4 weekly (initial policy), plus a rolling 48
 * hour window for 15-minute recovery checkpoints. Pure functions so the policy
 * is unit-tested without touching R2.
 */

export type StoredArtifact = {
  key: string;
  /** YYYY-MM-DD (UTC) of the backup day, parsed from the key path. */
  date: string;
  /** Upload time; used for checkpoint age pruning. */
  uploadedAt?: Date;
};

export type DailyRetentionPolicy = {
  dailyKeep: number;
  weeklyKeep: number;
};

const DAILY_RE = /(?:^|\/)daily\/(\d{4}-\d{2}-\d{2})\//;

/** Extracts the YYYY-MM-DD day from a backup object key. */
export function backupDateFromKey(key: string): string | null {
  const match = key.match(DAILY_RE);
  return match?.[1] ?? null;
}

/** ISO week identifier (e.g. 2026-W51) for a YYYY-MM-DD date. */
export function isoWeekKey(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  const day = parsed.getUTCDay() || 7;
  parsed.setUTCDate(parsed.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(parsed.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((parsed.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${parsed.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Chooses which daily artifacts to delete. Keeps the newest `dailyKeep` daily
 * objects and, from the older ones, the newest object of up to `weeklyKeep`
 * distinct ISO weeks.
 */
export function selectDailyDeletions(
  artifacts: StoredArtifact[],
  policy: DailyRetentionPolicy = { dailyKeep: 7, weeklyKeep: 4 },
): string[] {
  const withDate = artifacts
    .map((item) => ({ ...item, date: item.date || backupDateFromKey(item.key) || "" }))
    .filter((item) => item.date.length === 10);
  // Newest first: by date, then key name (timestamped file names sort lexically).
  withDate.sort((a, b) =>
    a.date === b.date ? b.key.localeCompare(a.key) : b.date.localeCompare(a.date),
  );

  const keep = new Set<string>();
  for (const item of withDate.slice(0, policy.dailyKeep)) keep.add(item.key);

  const weeks = new Map<string, StoredArtifact>();
  for (const item of withDate.slice(policy.dailyKeep)) {
    const week = isoWeekKey(item.date);
    if (!weeks.has(week)) weeks.set(week, item);
  }
  const newestWeeks = [...weeks.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, policy.weeklyKeep);
  for (const [, item] of newestWeeks) keep.add(item.key);

  return withDate.filter((item) => !keep.has(item.key)).map((item) => item.key);
}

/** Checkpoints older than `keepHours` are pruned (default 48h ≈ 192 files). */
export function selectCheckpointDeletions(
  artifacts: StoredArtifact[],
  now: Date = new Date(),
  keepHours = 48,
): string[] {
  const cutoff = now.getTime() - keepHours * 60 * 60 * 1000;
  return artifacts
    .filter((item) => item.uploadedAt && item.uploadedAt.getTime() < cutoff)
    .map((item) => item.key);
}

import { describe, expect, it, beforeEach } from "vitest";
import { sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { dispatchOutbox, DISPATCH_LEASE_MS } from "./dispatch";

describe.skipIf(!hasDb)("B93 distributed outbox dispatch coordination", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`delete from outbox_dispatch_leases where lease_name = 'outbox_global'`,
    );
  });

  it("coalesces concurrent in-process dispatches into one sweep", async () => {
    const [a, b] = await Promise.all([
      dispatchOutbox({ limit: 1 }),
      dispatchOutbox({ limit: 1 }),
    ]);
    expect(a.coalesced === true || b.coalesced === true).toBe(true);
    const leases = await getDb().execute(
      sql`select holder from outbox_dispatch_leases where lease_name = 'outbox_global'`,
    );
    const rows = Array.isArray(leases)
      ? leases
      : ((leases as { rows?: unknown[] }).rows ?? []);
    expect(rows).toHaveLength(0);
  });

  it("bounds the coordination lease so a frozen invocation cannot block hints for 45s", () => {
    expect(DISPATCH_LEASE_MS).toBeGreaterThanOrEqual(5_000);
    expect(DISPATCH_LEASE_MS).toBeLessThanOrEqual(15_000);
  });

  it("reclaims an expired durable coordination lease", async () => {
    await getDb().execute(sql`
      insert into outbox_dispatch_leases (lease_name, holder, acquired_at, expires_at)
      values ('outbox_global', 'dead-worker', now() - interval '2 minutes', now() - interval '1 minute')
    `);
    const result = await dispatchOutbox({ limit: 1 });
    expect(result.coalesced).not.toBe(true);
    const leases = await getDb().execute(
      sql`select holder from outbox_dispatch_leases where lease_name = 'outbox_global'`,
    );
    const rows = Array.isArray(leases)
      ? leases
      : ((leases as { rows?: unknown[] }).rows ?? []);
    expect(rows).toHaveLength(0);
  });
});

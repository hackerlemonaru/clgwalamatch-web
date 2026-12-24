import postgres from "postgres";

/**
 * CI must never silently skip database integration suites. Local runs without
 * PostgreSQL still report those suites as skipped; CI fails fast instead.
 */
export default async function globalSetup(): Promise<void> {
  if (!process.env.CI) return;
  const url = process.env.TEST_DATABASE_URL?.trim() ?? "";
  const loopback = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(url);
  if (!url || !loopback) {
    throw new Error(
      "CI requires TEST_DATABASE_URL pointing at the isolated loopback PostgreSQL service",
    );
  }
  const sql = postgres(url, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 2,
    prepare: false,
    onnotice: () => undefined,
  });
  try {
    const rows = await sql<{ count: number }[]>`
      select count(*)::int as count
        from information_schema.tables
       where table_schema = 'public' and table_name = 'provider_nodes'
    `;
    if (Number(rows[0]?.count ?? 0) !== 1) {
      throw new Error(
        "CI test database is not migrated: provider_nodes table is missing",
      );
    }
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

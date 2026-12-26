/**
 * Prepares the disposable loopback database used by CI integration tests.
 *
 * The workflow provisions an empty PostgreSQL service and points
 * TEST_DATABASE_URL at it. Tests create and drop their own per-suite
 * databases; this script only applies the control-database schema once.
 */
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh/adapters";
import { classifyDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

async function main() {
  const url = process.env.TEST_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_DATABASE_URL is required to prepare the CI test database");
  }
  const classification = classifyDatabaseTarget(url);
  if (!classification.urlIdentity.loopback) {
    throw new Error(
      `ci-test-db-refuses-non-loopback-target:${classification.urlIdentity.hostname}/${classification.urlIdentity.database}`,
    );
  }
  if (classification.production) {
    throw new Error("ci-test-db-refuses-production-target");
  }
  const result = await applyMigrationsToUrl(url);
  console.log(
    `ci-test-db-ready database=${classification.urlIdentity.database} applied=${result.applied} skipped=${result.skipped}`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

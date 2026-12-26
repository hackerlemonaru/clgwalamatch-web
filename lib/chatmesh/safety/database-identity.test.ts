import { describe, expect, it } from "vitest";
import {
  PRODUCTION_ALLOW_ENV,
  PRODUCTION_AUTHORIZATION_CONFIRMATION,
  PRODUCTION_AUTHORIZATION_ENV,
  PRODUCTION_OPERATION_ENV,
  PRODUCTION_OPERATOR_ENV,
  assertDatabaseTarget,
  classifyDatabaseTarget,
  productionAuthorizationStatus,
} from "./database-identity";

const productionUrl =
  "postgres://produser:secret@ep-main-123.c-5.ap-southeast-1.aws.neon.tech/neondb";
const stagingUrl =
  "postgres://stage:secret@ep-staging-a2.c-5.ap-southeast-1.aws.neon.tech/neondb";

function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    CHAT_PRODUCTION_DATABASE_URL: productionUrl,
    CHAT_NEON_DATABASE_URL_2: stagingUrl,
    ...extra,
  };
}

describe("database identity safety guard", () => {
  it("classifies the production .env.local reference, including a pooler URL, as production", () => {
    const direct = classifyDatabaseTarget(productionUrl, { env: env() });
    expect(direct.production).toBe(true);
    expect(direct.role).toBe("production");
    expect(direct.productionReasons).toContain("matches_production_reference");

    const pooled = classifyDatabaseTarget(
      "postgres://produser:secret@ep-main-123-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb",
      {
        env: env({
          CHAT_PRODUCTION_DATABASE_URL:
            "postgres://u:p@ep-main-123.c-5.ap-southeast-1.aws.neon.tech/neondb",
        }),
      },
    );
    expect(pooled.production).toBe(true);
    expect(pooled.productionReasons).toContain("matches_production_reference");
  });

  it("blocks an accidental production collector before connecting", async () => {
    await expect(
      assertDatabaseTarget({
        url: productionUrl,
        operation: "collect-quota",
        env: env(),
      }),
    ).rejects.toThrow(/production_mutation_blocked:collect-quota:.*missing=/);
  });

  it("requires exact operation, operator, allow flag and confirmation phrase for production mutations", () => {
    const authorized = env({
      [PRODUCTION_ALLOW_ENV]: "1",
      [PRODUCTION_AUTHORIZATION_ENV]: PRODUCTION_AUTHORIZATION_CONFIRMATION,
      [PRODUCTION_OPERATOR_ENV]: "owner:aryan",
      [PRODUCTION_OPERATION_ENV]: "collect-quota",
    });
    expect(
      productionAuthorizationStatus({ env: authorized, operation: "collect-quota" })
        .authorized,
    ).toBe(true);
    expect(
      productionAuthorizationStatus({ env: authorized, operation: "backup" }).authorized,
    ).toBe(false);
    expect(
      productionAuthorizationStatus({
        env: { ...authorized, [PRODUCTION_AUTHORIZATION_ENV]: "wrong" },
        operation: "collect-quota",
      }).authorized,
    ).toBe(false);
    expect(
      productionAuthorizationStatus({
        env: { ...authorized, [PRODUCTION_OPERATOR_ENV]: "" },
        operation: "collect-quota",
      }).authorized,
    ).toBe(false);
  });

  it("allows configured staging hosts and rejects unclassified remote cloud targets", () => {
    const staging = classifyDatabaseTarget(stagingUrl, { env: env() });
    expect(staging.role).toBe("staging");
    expect(staging.production).toBe(false);

    const unknown = classifyDatabaseTarget(
      "postgres://u:p@ep-unknown-999.c-5.ap-southeast-1.aws.neon.tech/neondb",
      { env: env() },
    );
    expect(unknown.role).toBe("unknown");
  });

  it("fails closed before connecting for an unclassified cloud target", async () => {
    await expect(
      assertDatabaseTarget({
        url: "postgres://u:p@ep-unknown-999.c-5.ap-southeast-1.aws.neon.tech/neondb",
        operation: "test-cleanup",
        env: env(),
      }),
    ).rejects.toThrow(/database_target_blocked_unclassified_cloud_target/);
  });

  it("treats loopback test databases as safe and rejects production markers on any host", () => {
    const local = classifyDatabaseTarget("postgres://cwm@127.0.0.1:56432/cwm_test", {
      env: { CHAT_PRODUCTION_DATABASE_URL: productionUrl },
    });
    expect(local.role).toBe("loopback");
    expect(local.production).toBe(false);

    const prodMarker = classifyDatabaseTarget("postgres://u:p@ep-prod-db.neon.tech/app", {
      env: {},
    });
    expect(prodMarker.production).toBe(true);
    expect(prodMarker.productionReasons).toContain("host_marker");
  });

  it("does not include credentials in any rejection message", async () => {
    let message = "";
    try {
      await assertDatabaseTarget({
        url: productionUrl,
        operation: "final-dbmesh-acceptance",
        env: env(),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("production_mutation_blocked");
    expect(message).not.toContain("secret");
    expect(message).not.toContain("produser");
  });
});

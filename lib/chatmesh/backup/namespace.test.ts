import { describe, expect, it } from "vitest";
import {
  assertKeyWithinNamespace,
  isKeyWithinNamespace,
  resolveBackupNamespace,
  sourceMatchesDestination,
} from "./namespace";

describe("backup namespace isolation (B95)", () => {
  it("pins cloud staging to its isolated prefix and rejects production/main", () => {
    expect(
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh/cloud-staging",
      }),
    ).toMatchObject({
      namespace: "cloud-staging",
      prefix: "backups/chatmesh/cloud-staging",
    });
    expect(() =>
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh",
      }),
    ).toThrow(/not_isolated/);
    expect(() =>
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh/prod",
      }),
    ).toThrow(/not_isolated/);
  });

  it("separates production and NOVA staging and rejects legacy laptop prefix by default", () => {
    expect(
      resolveBackupNamespace({
        role: "production",
        environment: "production",
        configuredPrefix: "backups/chatmesh/prod",
      }).namespace,
    ).toBe("production");
    expect(
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh/nova-staging",
      }).namespace,
    ).toBe("nova-staging");
    expect(() =>
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh/laptop-staging",
      }),
    ).toThrow(/legacy_prefix/);
    expect(
      resolveBackupNamespace({
        role: "staging",
        environment: "staging",
        configuredPrefix: "backups/chatmesh/laptop-staging",
        allowLegacyLaptopStaging: true,
      }).legacy,
    ).toBe(true);
  });

  it("only permits keys and source identities inside the matching namespace", () => {
    const prefix = "backups/chatmesh/cloud-staging";
    expect(
      isKeyWithinNamespace(`${prefix}/daily/2026-12-23/x.cwm.enc`, prefix, "daily"),
    ).toBe(true);
    expect(
      isKeyWithinNamespace(
        `backups/chatmesh/daily/2026-12-23/x.cwm.enc`,
        prefix,
        "daily",
      ),
    ).toBe(false);
    expect(isKeyWithinNamespace(`${prefix}/daily/../prod/x`, prefix, "daily")).toBe(
      false,
    );
    expect(() =>
      assertKeyWithinNamespace("backups/chatmesh/prod/daily/x", prefix, "daily"),
    ).toThrow(/outside_namespace/);
    expect(
      sourceMatchesDestination({
        sourceEnvironment: "staging",
        sourcePrefix: prefix,
        destinationPrefix: prefix,
      }),
    ).toBe(true);
    expect(
      sourceMatchesDestination({
        sourceEnvironment: "production",
        sourcePrefix: "backups/chatmesh/prod",
        destinationPrefix: prefix,
      }),
    ).toBe(false);
  });
});

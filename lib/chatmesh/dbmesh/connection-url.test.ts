import { describe, expect, it } from "vitest";
import {
  controlRuntimeDatabaseUrl,
  isPooledConnectionUrl,
  nodeRuntimeDatabaseUrl,
  resolvePooledRuntimeUrl,
} from "./connection-url";

const direct =
  "postgresql://user:secret@ep-jolly-wind-bip53ioc.c-5.ap-southeast-1.aws.neon.tech/chatmesh_app?sslmode=require";
const pooled =
  "postgresql://user:secret@ep-jolly-wind-bip53ioc-pooler.c-5.ap-southeast-1.aws.neon.tech/chatmesh_app?sslmode=require";

describe("runtime pooled URL selection", () => {
  it("accepts a Neon pooler URL that matches the direct host and database", () => {
    expect(
      resolvePooledRuntimeUrl({ directUrl: direct, pooledUrl: pooled, label: "test" }),
    ).toBe(pooled);
    expect(isPooledConnectionUrl(pooled)).toBe(true);
    expect(isPooledConnectionUrl(direct)).toBe(false);
  });

  it("refuses a pooled URL for another host or database", () => {
    expect(() =>
      resolvePooledRuntimeUrl({
        directUrl: direct,
        pooledUrl: pooled.replace("/chatmesh_app", "/other_db"),
        label: "test",
      }),
    ).toThrow(/pooled_url_target_mismatch/);
    expect(() =>
      resolvePooledRuntimeUrl({
        directUrl: direct,
        pooledUrl: pooled.replace("jolly-wind", "dawn-hill"),
        label: "test",
      }),
    ).toThrow(/pooled_url_target_mismatch/);
  });

  it("falls back to the direct URL when no pooled URL is configured", () => {
    expect(
      resolvePooledRuntimeUrl({ directUrl: direct, pooledUrl: "", label: "test" }),
    ).toBe(direct);
  });

  it("uses DATABASE_POOL_URL only for the control runtime, not for migrations", () => {
    expect(
      controlRuntimeDatabaseUrl({ DATABASE_URL: direct, DATABASE_POOL_URL: pooled }),
    ).toBe(pooled);
    expect(controlRuntimeDatabaseUrl({ DATABASE_URL: direct })).toBe(direct);
  });

  it("selects explicit or name-mapped pooled node URLs and keeps direct URLs otherwise", () => {
    expect(
      nodeRuntimeDatabaseUrl({
        id: "node-a2",
        name: "neon-chatmesh-a2",
        directUrl: direct,
        env: { CHAT_NEON_POOLED_DATABASE_URL_2: pooled },
      }),
    ).toBe(pooled);
    expect(
      nodeRuntimeDatabaseUrl({
        id: "node-a2",
        name: "neon-chatmesh-a2",
        directUrl: direct,
        config: { pooledDatabaseUrlEnv: "CUSTOM_POOL_URL" },
        env: { CUSTOM_POOL_URL: pooled },
      }),
    ).toBe(pooled);
    expect(
      nodeRuntimeDatabaseUrl({
        id: "node-a2",
        name: "neon-chatmesh-a2",
        directUrl: direct,
        env: {},
      }),
    ).toBe(direct);
    expect(() =>
      nodeRuntimeDatabaseUrl({
        id: "node-a2",
        name: "neon-chatmesh-a2",
        directUrl: direct,
        env: { CHAT_NEON_POOLED_DATABASE_URL_2: "not-a-url" },
      }),
    ).toThrow(/database_url_invalid/);
  });

  it("supports an explicit id/name pool URL map", () => {
    const env = {
      CHATMESH_DB_POOL_URLS: JSON.stringify({ "node-a2": pooled }),
    };
    expect(
      nodeRuntimeDatabaseUrl({
        id: "node-a2",
        name: "neon-chatmesh-a2",
        directUrl: direct,
        env,
      }),
    ).toBe(pooled);
  });
});

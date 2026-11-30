import { beforeEach, describe, expect, it, vi } from "vitest";

const values = vi.fn();
const insert = vi.fn(() => ({ values }));

vi.mock("@/lib/db", () => ({ getDb: () => ({ insert }) }));
vi.mock("@/lib/observability/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { hashIp, writeAdminAudit } from "./audit";

beforeEach(() => {
  insert.mockClear();
  values.mockReset();
  values.mockResolvedValue(undefined);
  process.env.BETTER_AUTH_SECRET = "test-secret-value";
});

describe("writeAdminAudit", () => {
  it("writes the acting admin, action, target and hashed IP", async () => {
    await writeAdminAudit({
      adminEmail: "owner@example.com",
      action: "set_status",
      targetUserId: "user-1",
      details: { status: "frozen", reason: "spam" },
      ip: "203.0.113.5",
    });

    expect(insert).toHaveBeenCalledTimes(1);
    const row = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(row.adminEmail).toBe("owner@example.com");
    expect(row.action).toBe("set_status");
    expect(row.targetUserId).toBe("user-1");
    expect(row.details).toEqual({ status: "frozen", reason: "spam" });
    expect(row.ipHash).toBe(hashIp("203.0.113.5"));
    expect(row.ipHash).not.toContain("203.0.113.5");
  });

  it("stores no IP hash when no request IP is available", async () => {
    await writeAdminAudit({ adminEmail: "owner@example.com", action: "admin_view" });
    const row = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(row.ipHash).toBeNull();
    expect(row.targetUserId).toBeNull();
    expect(row.details).toEqual({});
  });

  it("never throws when the log write fails", async () => {
    values.mockRejectedValueOnce(new Error("db down"));
    await expect(
      writeAdminAudit({ adminEmail: "owner@example.com", action: "de_match" }),
    ).resolves.toBeUndefined();
  });
});

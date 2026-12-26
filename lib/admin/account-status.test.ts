import { beforeEach, describe, expect, it, vi } from "vitest";

const throwDb = vi.fn(() => {
  throw new Error("database unreachable");
});

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    select: throwDb,
    update: throwDb,
    insert: throwDb,
    delete: throwDb,
  }),
}));

import {
  accountState,
  isAccountActive,
  moderatedUserIds,
} from "@/lib/admin/account-status";

describe("account status fail-closed gate", () => {
  beforeEach(() => {
    throwDb.mockClear();
  });

  it("returns unavailable instead of active when the database fails", async () => {
    await expect(accountState("user-1")).resolves.toBe("unavailable");
    await expect(isAccountActive("user-1")).resolves.toBe(false);
  });

  it("does not return an empty moderation list on a database error", async () => {
    await expect(moderatedUserIds()).rejects.toThrow("database unreachable");
  });
});

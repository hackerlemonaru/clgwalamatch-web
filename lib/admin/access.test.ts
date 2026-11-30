import { beforeEach, describe, expect, it, vi } from "vitest";

const getSession = vi.fn();
const isAdminEmail = vi.fn();
const checkLimit = vi.fn();

vi.mock("@/lib/auth/session", () => ({
  getSession: (...args: unknown[]) => getSession(...args),
}));
vi.mock("@/lib/env", () => ({
  isAdminEmail: (...args: unknown[]) => isAdminEmail(...args),
}));
vi.mock("@/lib/ratelimit", () => ({
  checkLimit: (...args: unknown[]) => checkLimit(...args),
}));
vi.mock("@/lib/http/client-ip", () => ({ clientIp: () => "203.0.113.5" }));

import { adminApiGuard, getAdminSession } from "./access";

const session = {
  user: {
    id: "u1",
    email: "owner@example.com",
    name: "Owner",
    emailVerified: true,
    collegeId: null,
    ageVerifiedAt: new Date(),
  },
  session: { id: "s1", expiresAt: new Date() },
};

beforeEach(() => {
  getSession.mockReset();
  isAdminEmail.mockReset();
  checkLimit.mockReset();
  checkLimit.mockReturnValue(true);
});

describe("getAdminSession", () => {
  it("returns null when signed out", async () => {
    getSession.mockResolvedValue(null);
    expect(await getAdminSession()).toBeNull();
    expect(isAdminEmail).not.toHaveBeenCalled();
  });

  it("returns null for a signed-in account outside the allowlist", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(false);
    expect(await getAdminSession()).toBeNull();
  });

  it("returns the session only when the allowlist matches", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(true);
    expect(await getAdminSession()).toEqual(session);
    expect(isAdminEmail).toHaveBeenCalledWith("owner@example.com");
  });

  it("refuses an allowlisted but unverified email", async () => {
    getSession.mockResolvedValue({
      ...session,
      user: { ...session.user, emailVerified: false },
    });
    isAdminEmail.mockReturnValue(true);
    expect(await getAdminSession()).toBeNull();
  });
});

describe("adminApiGuard", () => {
  it("answers 404, not 403, for a non-admin", async () => {
    getSession.mockResolvedValue(null);
    const response = await adminApiGuard(
      new Request("http://localhost:3100/api/admin/actions"),
    );
    expect(response?.status).toBe(404);
  });

  it("rate limits an allowed admin", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(true);
    checkLimit.mockReturnValue(false);
    const response = await adminApiGuard(
      new Request("http://localhost:3100/api/admin/actions"),
    );
    expect(response?.status).toBe(429);
  });

  it("rejects a mutation from a foreign origin", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(true);
    const request = new Request("http://localhost:3100/api/admin/actions", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
    });
    const response = await adminApiGuard(request, { mutation: true });
    expect(response?.status).toBe(404);
  });

  it("rejects a non-JSON mutation", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(true);
    const request = new Request("http://127.0.0.1:3100/api/admin/actions", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:3100", "content-type": "text/plain" },
    });
    const response = await adminApiGuard(request, { mutation: true });
    expect(response?.status).toBe(415);
  });

  it("allows a same-origin JSON mutation from an allowlisted admin", async () => {
    getSession.mockResolvedValue(session);
    isAdminEmail.mockReturnValue(true);
    const request = new Request("http://127.0.0.1:3100/api/admin/actions", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:3100", "content-type": "application/json" },
    });
    expect(await adminApiGuard(request, { mutation: true })).toBeNull();
  });
});

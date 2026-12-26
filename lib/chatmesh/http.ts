import { NextResponse } from "next/server";
import { requireVerifiedUserDetailed } from "@/lib/auth/guard";
import { CHAT_ERROR_STATUS, type ChatErrorCode } from "@/lib/chatmesh/contracts";
import type { ChatResult } from "@/lib/chatmesh/core/service";
import { withPerf } from "@/lib/chatmesh/observability/perf";
import {
  currentRequestTrace,
  recordAuthMs,
} from "@/lib/chatmesh/observability/request-trace";

/**
 * Thin HTTP façade helpers for /api/chatmesh/*. Stable codes and statuses;
 * no 200 is ever invented for a failed backend call.
 */

export function jsonError(
  code: ChatErrorCode | "INTERNAL",
  message?: string,
  status?: number,
) {
  const resolved =
    status ?? (code === "INTERNAL" ? 500 : (CHAT_ERROR_STATUS[code] ?? 500));
  return NextResponse.json(
    { ok: false, code: code === "INTERNAL" ? "UNAVAILABLE" : code, message },
    { status: resolved, headers: { "Cache-Control": "no-store" } },
  );
}

export function jsonResult<T>(result: ChatResult<T>) {
  if (!result.ok) return jsonError(result.code, result.message);
  return NextResponse.json(
    { ok: true, data: result.data },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function requireChatUser(): Promise<
  | { ok: true; userId: string; sessionId: string | null }
  | { ok: false; response: NextResponse }
> {
  const trace = currentRequestTrace();
  const authStarted = performance.now();
  const gate = await withPerf("authentication", () => requireVerifiedUserDetailed());
  recordAuthMs(trace, performance.now() - authStarted, gate.ok);
  if (gate.ok) return { ok: true, userId: gate.userId, sessionId: gate.sessionId };
  if (gate.code === "AUTH_UNAUTHENTICATED") {
    return { ok: false, response: jsonError("AUTH_REQUIRED") };
  }
  if (gate.code === "AUTH_UNDERAGE") {
    return { ok: false, response: jsonError("AUTH_REVOKED", undefined, 403) };
  }
  if (gate.code === "UNAVAILABLE") {
    return { ok: false, response: jsonError("UNAVAILABLE") };
  }
  return { ok: false, response: jsonError("AUTH_REVOKED") };
}

export async function readJson(request: Request): Promise<unknown | null> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

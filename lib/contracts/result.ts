/**
 * The only shape a server action or route handler returns to the client.
 * Codes are stable; the client maps them to warm, human copy.
 */

export const ERROR_CODES = [
  "AUTH_UNAUTHENTICATED",
  "AUTH_UNDERAGE",
  "AUTH_REVOKED",
  "VALIDATION_FAILED",
  "RATE_LIMITED",
  "NOT_FOUND",
  "CONFLICT",
  "SAFETY_BLOCKED",
  "RESET_REQUIRED",
  "QUOTA_GUARD",
  "RETRY_AFTER",
  "UNAVAILABLE",
  "PENDING",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ActionResult<T> =
  { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };

/** Never show a raw code or "Error 500" to a student. */
export const WARM_COPY: Record<ErrorCode, string> = {
  AUTH_UNAUTHENTICATED: "Log in once and you're back in.",
  AUTH_UNDERAGE: "clgwalamatch is only for people 18 and older.",
  AUTH_REVOKED: "This session is no longer active. Sign in again.",
  VALIDATION_FAILED: "Something looks off — check the fields and try again.",
  RATE_LIMITED: "Easy there 😅 Give it a minute and try again.",
  NOT_FOUND: "We couldn't find that. It may have been removed.",
  CONFLICT: "That already happened — refreshing should show it.",
  SAFETY_BLOCKED: "This one's off-limits for safety reasons.",
  RESET_REQUIRED: "This chat needs a refresh to catch up.",
  QUOTA_GUARD: "The service is at capacity right now. Try again shortly.",
  RETRY_AFTER: "Give it a moment, then try again.",
  UNAVAILABLE: "We can't reach the service right now. Your message stays pending.",
  PENDING: "Still sending — it will go out when the connection returns.",
  INTERNAL: "Something broke on our side. Try again in a moment.",
};

export function ok<T>(data: T): ActionResult<T> {
  return { ok: true, data };
}

export function fail(code: ErrorCode, message?: string): ActionResult<never> {
  return { ok: false, code, message: message ?? WARM_COPY[code] };
}

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

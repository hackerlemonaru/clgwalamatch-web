/**
 * Client IP, derived server-side.
 *
 * `x-forwarded-for` is a list that any client can prepend to, so the LEFT-most
 * entry is attacker-controlled. Behind one nginx/Vercel hop the trustworthy
 * value is the LAST entry (the address the proxy appended). `x-real-ip` is set
 * by the proxy itself and wins when present.
 *
 * This is only ever used to key a rate limiter and to hash a sign-in event; it
 * is never stored raw and never trusted for authorization.
 */
export function clientIp(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }

  return "unknown";
}

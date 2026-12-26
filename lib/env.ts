import { z } from "zod";

/**
 * Server env access. Parsed lazily and cached, so a build never needs secrets
 * and a runtime misconfiguration produces one clear error instead of a
 * mysterious undefined.
 */
const serverSchema = z.object({
  APP_ORIGIN: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1).optional(),
  BETTER_AUTH_SECRET: z.string().min(16).optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),

  /** Transactional email (signup confirmation links). Sent through Resend. */
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional(),

  /**
   * Calls. LIVEKIT_* is the first project, _2 the spare, _3 a third if one is
   * ever added. Every complete triple is a provider; the app probes them in
   * order and moves a call to the next one that answers (see lib/calls).
   */
  LIVEKIT_URL: z.string().min(1).optional(),
  LIVEKIT_API_KEY: z.string().min(1).optional(),
  LIVEKIT_API_SECRET: z.string().min(1).optional(),
  LIVEKIT_URL_2: z.string().min(1).optional(),
  LIVEKIT_API_KEY_2: z.string().min(1).optional(),
  LIVEKIT_API_SECRET_2: z.string().min(1).optional(),
  LIVEKIT_URL_3: z.string().min(1).optional(),
  LIVEKIT_API_KEY_3: z.string().min(1).optional(),
  LIVEKIT_API_SECRET_3: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  // Storage. All four are required before uploads are offered in the UI.
  R2_ACCOUNT_ID: z.string().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  R2_BUCKET: z.string().min(1).optional(),
  R2_ENDPOINT: z.string().url().optional(),

  /**
   * Photo moderation. The `reviewed` flag is what keeps a profile out of
   * discovery. Until the owner has a review queue, uploads self-approve; set
   * this to "false" before public launch to require manual review.
   */
  PHOTO_AUTO_APPROVE: z.enum(["true", "false"]).default("true"),

  /** Owner email: unlocks the demo-data console in settings. */
  OWNER_EMAIL: z.string().email().optional(),

  /**
   * Admin console allowlist, comma-separated. Unset means /admin is a 404 for
   * everyone, including the owner. Checked server-side on every render and
   * every admin API call (lib/admin/access.ts) — never trusted from the client.
   */
  ADMIN_EMAILS: z.string().optional(),
});

export type ServerEnv = z.infer<typeof serverSchema>;

let cached: ServerEnv | null = null;

export function env(): ServerEnv {
  if (cached) return cached;
  const parsed = serverSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  cached = parsed.data;
  return cached;
}

/** Public origin, safe to read in any layer. */
export function appOrigin(): string {
  return env().APP_ORIGIN.replace(/\/$/, "");
}

export function photoAutoApprove(): boolean {
  return env().PHOTO_AUTO_APPROVE === "true";
}

export function isOwnerEmail(email: string | null | undefined): boolean {
  const owner = env().OWNER_EMAIL?.toLowerCase();
  return Boolean(owner && email && email.toLowerCase() === owner);
}

/** Parsed admin allowlist. Empty when unset or malformed — fail closed. */
export function adminEmails(): string[] {
  const raw = env().ADMIN_EMAILS ?? "";
  return raw
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.includes("@"));
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return adminEmails().includes(email.trim().toLowerCase());
}

export function googleAuthEnabled(): boolean {
  const e = env();
  return Boolean(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET);
}

/** Test seam only. */
export function resetEnvCache(): void {
  cached = null;
}

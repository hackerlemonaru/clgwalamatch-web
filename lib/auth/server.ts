import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createEmailVerificationToken } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { oneTimeToken } from "better-auth/plugins/one-time-token";
import { evaluateDob } from "@/lib/auth/age";
import { sendAccountVerificationEmail } from "@/lib/auth/email-verification";
import {
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
} from "@/lib/auth/password-reset-email";
import { getDb } from "@/lib/db";
import { accounts, sessions, users, verifications } from "@/lib/db/schema";
import { appOrigin, env, googleAuthEnabled } from "@/lib/env";
import { recordLoginEvent } from "@/lib/safety/login-events";

const globalForAuth = globalThis as unknown as { __cwmAuth?: Auth };

function buildAuth() {
  const e = env();

  if (!e.BETTER_AUTH_SECRET) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set. Run `openssl rand -base64 32` and add it to .env.local.",
    );
  }

  return betterAuth({
    appName: "clgwalamatch",
    baseURL: e.APP_ORIGIN,
    secret: e.BETTER_AUTH_SECRET,
    /**
     * Production trusts exactly APP_ORIGIN. Development also accepts the two
     * loopback spellings, because the preview panel and `localhost` differ and
     * Better Auth rejects a mismatched Origin outright.
     */
    trustedOrigins:
      process.env.NODE_ENV === "production"
        ? [e.APP_ORIGIN]
        : [e.APP_ORIGIN, "http://localhost:3100", "http://127.0.0.1:3100"],
    database: drizzleAdapter(getDb(), {
      provider: "pg",
      // Keys are Better Auth model names; values are our tables.
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
      },
    }),
    advanced: {
      cookiePrefix: "cwm",
      /**
       * Secure cookies only when the public origin is https.
       *
       * Keying this off NODE_ENV broke every production build served over
       * plain http: sign-in returned 200, the browser dropped the `Secure`
       * cookie on an http origin, and each tab bounced straight back to
       * /signin. The flag belongs to the origin's scheme, not the build mode.
       */
      useSecureCookies: e.APP_ORIGIN.startsWith("https://"),
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      /**
       * The signed cookie carries the session payload for 60 seconds. This is
       * measured, not theoretical: resolving the session from Postgres cost
       * ~620ms per page from India to the Singapore region, and it is the first
       * of four sequential reads, so it set the floor for every tab tap.
       *
       * The gate that actually matters — 18+ verified and not deleted — is
       * still read from `users` on every request (lib/auth/verified.ts), so a
       * deleted account or an unverified one is blocked immediately. Only
       * session revocation lags, by at most a minute, and the cookie is
       * HMAC-signed with BETTER_AUTH_SECRET so it cannot be forged.
       */
      cookieCache: { enabled: true, maxAge: 60 },
    },
    /**
     * Better Auth's defaults are 100 requests per 10 seconds per IP and nothing
     * path-specific — far too loose for a password endpoint, and in-memory (so
     * a restart resets it). These rules are the ones that actually matter.
     * A single instance is the deployment, so the memory store is honest here;
     * swapping it for Redis is a one-line `secondaryStorage` change.
     */
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 3600, max: 5 },
        "/sign-in/social": { window: 60, max: 20 },
        "/request-password-reset": { window: 3600, max: 5 },
        "/reset-password": { window: 900, max: 10 },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
      /**
       * A password signup has to confirm its email before a session exists.
       * Google accounts arrive verified by Google and are not affected.
       */
      requireEmailVerification: true,
      /**
       * Forgot-password mail and the "your password changed" security notice.
       * The reset link works for 1 hour and can be used once.
       */
      resetPasswordTokenExpiresIn: 60 * 60,
      sendResetPassword: async ({ user, url }) => {
        await sendPasswordResetEmail({ user, url });
      },
      onPasswordReset: async ({ user }) => {
        await sendPasswordChangedEmail({ user });
      },
      /**
       * A repeat signup for an account that never confirmed its email sends a
       * fresh confirmation link. Verified accounts get nothing (and the
       * response is generic either way, so this reveals nothing).
       */
      onExistingUserSignUp: async ({ user }) => {
        if (user.emailVerified) return;
        const e = env();
        if (!e.BETTER_AUTH_SECRET) return;
        const token = await createEmailVerificationToken(
          e.BETTER_AUTH_SECRET,
          user.email,
          undefined,
          60 * 60,
          { userId: user.id },
        );
        const url = `${appOrigin()}/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent("/email-verified")}`;
        await sendAccountVerificationEmail({ user, url });
      },
    },
    /**
     * Each password signup gets one confirmation link (valid for 1 hour).
     * Opening it verifies the address and signs that browser in; the waiting
     * screen in the app notices and signs the app in too.
     */
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      expiresIn: 60 * 60,
      sendVerificationEmail: async ({ user, url }) => {
        await sendAccountVerificationEmail({ user, url });
      },
    },
    socialProviders: googleAuthEnabled()
      ? {
          google: {
            clientId: e.GOOGLE_CLIENT_ID as string,
            clientSecret: e.GOOGLE_CLIENT_SECRET as string,
          },
        }
      : {},
    user: {
      additionalFields: {
        dob: {
          type: "string",
          required: false,
          input: true,
          // Private: never echoed back in session/user payloads.
          returned: false,
        },
        collegeId: {
          type: "number",
          required: false,
          input: true,
        },
        /**
         * Required at registration. Enforced again in the create hook, because
         * this endpoint is reachable by script and `required: false` only
         * describes the client field.
         */
        gender: {
          type: "string",
          required: false,
          input: true,
          returned: true,
        },
        /**
         * Must be `returned` — every gate (layout, action, middleware handoff)
         * reads it off the session. It is a timestamp, not personal data.
         */
        ageVerifiedAt: {
          type: "date",
          required: false,
          input: false,
          returned: true,
        },
        /** DPDP proof of consent. Never accepted from the client directly. */
        consentAt: {
          type: "date",
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          /**
           * Server-side 18+ gate. Runs for email/password signup; Google signups
           * arrive without a DOB and stay locked out of the app until they pass
           * the same check in onboarding (server/actions/age.ts).
           */
          before: async (user, ctx) => {
            const raw = (user as Record<string, unknown>).dob;
            const dob = typeof raw === "string" ? raw : undefined;
            const isPasswordSignup = ctx?.path?.includes("/sign-up/email") ?? false;

            /**
             * Consent is enforced here, not only in the form: a scripted
             * signup posts to this endpoint directly. The body carries the
             * hidden `consent=yes` field the checkbox writes.
             */
            if (isPasswordSignup) {
              const body = ctx?.body as Record<string, unknown> | undefined;
              if (body?.consent !== "yes") {
                throw new APIError("BAD_REQUEST", {
                  code: "CONSENT_REQUIRED",
                  message:
                    "Please accept the Privacy Policy and Terms, and confirm you are 18 or older.",
                });
              }
            }

            if (isPasswordSignup) {
              const gender = (user as Record<string, unknown>).gender;
              if (gender !== "woman" && gender !== "man" && gender !== "other") {
                throw new APIError("BAD_REQUEST", {
                  code: "VALIDATION_FAILED",
                  message: "Select your gender — it is required to build your profile.",
                });
              }
            }

            if (!dob) {
              if (isPasswordSignup) {
                throw new APIError("BAD_REQUEST", {
                  code: "VALIDATION_FAILED",
                  message: "Enter your date of birth — we need it to keep this 18+.",
                });
              }
              return { data: { ...user, ageVerifiedAt: null } };
            }

            const decision = evaluateDob(dob);
            if (!decision.ok) {
              throw new APIError("FORBIDDEN", {
                code:
                  decision.reason === "UNDERAGE" ? "AUTH_UNDERAGE" : "VALIDATION_FAILED",
                message:
                  decision.reason === "UNDERAGE"
                    ? "clgwalamatch is only for people 18 and older."
                    : "That date of birth doesn't look right. Check it once more.",
              });
            }

            return {
              data: {
                ...user,
                dob: decision.dob,
                ageVerifiedAt: new Date(),
                // Stamped server-side, at the moment the account is created.
                ...(isPasswordSignup ? { consentAt: new Date() } : {}),
              } as typeof user,
            };
          },
        },
      },
      /**
       * Sign-in location log (lib/safety/login-events.ts). One row per
       * successful session, newest three kept, IP stored only as a keyed hash.
       * A failure here must never block a sign-in, so it is caught.
       *
       * `session.create.after` is the only hook that sees both the new session
       * id and Better Auth's own ipAddress/userAgent on every sign-in path —
       * email/password and Google land here identically.
       */
      session: {
        create: {
          after: async (session) => {
            const row = session as unknown as {
              id?: string;
              userId?: string;
              ipAddress?: string | null;
              userAgent?: string | null;
            };
            if (!row.userId) return;
            await recordLoginEvent({
              userId: row.userId,
              sessionId: row.id ?? null,
              ip: row.ipAddress ?? null,
              userAgent: row.userAgent ?? null,
            }).catch(() => undefined);
          },
        },
      },
    },
    plugins: [
      /**
       * One-time sign-in tokens move a Google session from the Custom Tab
       * (where OAuth has to run) into the app WebView: /app-handoff creates
       * the token, /app-auth verifies it inside the WebView cookie jar.
       * Hashed at rest, valid for 10 minutes, single use.
       */
      oneTimeToken({ expiresIn: 10, storeToken: "hashed" }),
      nextCookies(),
    ],
  });
}

type Auth = ReturnType<typeof buildAuth>;

/** Lazily built so `next build` never needs a database or a secret. */
export function getAuth(): Auth {
  if (!globalForAuth.__cwmAuth) {
    globalForAuth.__cwmAuth = buildAuth();
  }
  return globalForAuth.__cwmAuth;
}

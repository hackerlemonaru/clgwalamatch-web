import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { evaluateDob } from "@/lib/auth/age";
import { getDb } from "@/lib/db";
import { accounts, sessions, users, verifications } from "@/lib/db/schema";
import { env, googleAuthEnabled } from "@/lib/env";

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
      useSecureCookies: process.env.NODE_ENV === "production",
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
      requireEmailVerification: false,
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
        ageVerifiedAt: {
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
              },
            };
          },
        },
      },
    },
    plugins: [nextCookies()],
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

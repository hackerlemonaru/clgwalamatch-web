import { existsSync, readFileSync } from "node:fs";

import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit only loads `.env`, but Next.js convention is `.env.local`.
 * Read it by hand so migrations work locally without another dependency, and
 * stay a no-op on hosts (Vercel, CI) that inject DATABASE_URL directly.
 */
function loadLocalEnv(): void {
  if (process.env.DATABASE_URL || !existsSync(".env.local")) return;
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator);
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed.slice(separator + 1).replace(/^["']|["']$/g, "");
  }
}

loadLocalEnv();

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl && process.argv[1]?.includes("drizzle-kit")) {
  const command = process.argv[2];
  if (command !== "generate") {
    throw new Error("DATABASE_URL is required for drizzle-kit migrate/push/studio.");
  }
}

export default defineConfig({
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  casing: "snake_case",
  dbCredentials: { url: databaseUrl ?? "" },
  strict: true,
  verbose: true,
});

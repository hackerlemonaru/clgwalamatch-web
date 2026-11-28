import { defineConfig } from "drizzle-kit";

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

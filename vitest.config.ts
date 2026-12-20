import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(process.cwd()) },
  },
  test: {
    environment: "node",
    // Integration suites share one local Postgres database (outbox, registry,
    // telemetry tables), so run files serially instead of racing each other.
    fileParallelism: false,
  },
});

import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(process.cwd()) },
  },
  test: {
    environment: "node",
    globalSetup: ["./vitest.global-setup.ts"],
    // Integration suites share one local Postgres database (outbox, registry,
    // telemetry tables), so run files serially instead of racing each other.
    fileParallelism: false,
    // Bound the worker pool to the local PostgreSQL connection budget. The
    // default one-worker-per-core pool exceeded max_connections on 40+ core
    // hosts; production connection limits are not raised to accommodate tests.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS ?? 8),
    minWorkers: 1,
  },
});

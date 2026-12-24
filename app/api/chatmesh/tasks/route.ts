import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";
import { runQuotaCollection } from "@/lib/chatmesh/quota/collector";
import {
  checkAuthoritativeBackupFreshness,
  runCloudBackup,
} from "@/lib/chatmesh/backup/cloud-backup";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import { runRealtimeSelfTest } from "@/lib/chatmesh/realtime/self-test";
import { perfSnapshot } from "@/lib/chatmesh/observability/perf";
import { snapshotDbMetrics } from "@/lib/db/metrics";
import { snapshotProviderMetrics } from "@/lib/chatmesh/infra/provider-metrics";
import { runDbProbe } from "@/lib/chatmesh/observability/db-probe";
import { snapshotMeshRuntimeMetrics } from "@/lib/chatmesh/dbmesh/instrumentation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type TaskName =
  "outbox" | "quota" | "backup" | "freshness" | "realtime" | "diagnostics" | "all";

function authorized(request: Request): boolean {
  const secret = process.env.CHATMESH_TASK_SECRET ?? process.env.CRON_SECRET;
  const header = request.headers.get("authorization") ?? "";
  if (!secret || !header.startsWith("Bearer ")) return false;
  const supplied = header.slice("Bearer ".length);
  const a = Buffer.from(secret);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function validateCloudTarget(operation: string): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const validation = await assertDatabaseTarget({ url, operation });
  if (validation.classification.role !== "staging") {
    throw new Error(
      `cloud_task_requires_staging_target:got=${validation.classification.role}`,
    );
  }
}

async function runTask(
  task: TaskName,
  body: { trigger?: string },
  request?: Request,
): Promise<Record<string, unknown>> {
  if (task === "outbox") {
    await validateCloudTarget("cloud-outbox");
    const dispatched = await dispatchOutbox({ limit: 50 });
    return { task, dispatched };
  }
  if (task === "quota") {
    await validateCloudTarget("cloud-quota");
    const quota = await runQuotaCollection();
    return { task, quota };
  }
  if (task === "backup") {
    const backup = await runCloudBackup({
      kind: "daily",
      trigger: body.trigger ?? "cloud-task",
    });
    return { task, backup };
  }
  if (task === "freshness") {
    const freshness = await checkAuthoritativeBackupFreshness();
    return { task, freshness };
  }
  if (task === "realtime") {
    await validateCloudTarget("cloud-realtime");
    const results = await runRealtimeSelfTest();
    return { task, ok: results.every((result) => result.ok), results };
  }
  if (task === "diagnostics") {
    await validateCloudTarget("cloud-diagnostics");
    const db = await runDbProbe();
    let mesh: ReturnType<typeof snapshotMeshRuntimeMetrics> & { error?: string } =
      snapshotMeshRuntimeMetrics();
    try {
      const { getAppMeshContext } = await import("@/lib/chatmesh/dbmesh/app-router");
      await getAppMeshContext();
      mesh = snapshotMeshRuntimeMetrics();
    } catch (error) {
      mesh = {
        ...mesh,
        error:
          error instanceof Error ? error.message.slice(0, 160) : "mesh_context_failed",
      };
    }
    const vercelId = request?.headers.get("x-vercel-id") ?? null;
    const regionParts = vercelId ? vercelId.split("::") : [];
    return {
      task,
      region: {
        functionRegion: process.env.VERCEL_REGION ?? regionParts[1] ?? null,
        edgeRegion: regionParts[0] ?? null,
        vercelId,
        vercelEnv: process.env.VERCEL_ENV ?? null,
      },
      runtime: {
        node: process.version,
        platform: process.platform,
      },
      db,
      mesh,
      phases: perfSnapshot(true),
      dbMetrics: snapshotDbMetrics(),
      providers: snapshotProviderMetrics(),
    };
  }
  // `all` is a bounded acceptance helper: one pass of each background job.
  await validateCloudTarget("cloud-outbox");
  const dispatched = await dispatchOutbox({ limit: 50 });
  const freshness = await checkAuthoritativeBackupFreshness();
  return { task, dispatched, freshness };
}

export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  let body: { task?: string; trigger?: string } = {};
  try {
    body = (await request.json()) as { task?: string; trigger?: string };
  } catch {
    body = {};
  }
  const rawTask = (body.task ?? "outbox").toLowerCase();
  const allowed: TaskName[] = [
    "outbox",
    "quota",
    "backup",
    "freshness",
    "realtime",
    "diagnostics",
    "all",
  ];
  if (!allowed.includes(rawTask as TaskName)) {
    return NextResponse.json({ ok: false, error: "unknown_task" }, { status: 400 });
  }
  const task = rawTask as TaskName;
  const startedAt = Date.now();
  try {
    const result = await runTask(task, { trigger: body.trigger }, request);
    const freshness = result.freshness as
      { ok?: boolean; alert?: string | null } | undefined;
    const staleAlert = task === "freshness" && freshness && !freshness.ok;
    const selfTestFailed = result.ok === false;
    const backupPartial = task === "backup" && result.partial === true;
    const failed = staleAlert || selfTestFailed || backupPartial;
    return NextResponse.json(
      {
        ...result,
        ok: !failed,
        durationMs: Math.round((Date.now() - startedAt) * 100) / 100,
      },
      {
        status: failed ? 503 : 200,
        headers: { "cache-control": "no-store" },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      {
        ok: false,
        task,
        durationMs: Date.now() - startedAt,
        error: message.slice(0, 300),
      },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}

export async function GET() {
  return NextResponse.json(
    {
      ok: true,
      endpoint: "chatmesh-cloud-tasks",
      tasks: ["outbox", "quota", "backup", "freshness", "realtime", "diagnostics", "all"],
      auth: "POST with Authorization: Bearer <CHATMESH_TASK_SECRET>",
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * ChatMesh cloud-only scheduler (Cloudflare Workers Cron Trigger, free plan).
 *
 * Replaces the NOVA/laptop systemd timers for the cloud staging environment:
 * - every 15 minutes: outbox retry sweep + authoritative backup freshness check
 *   + provider quota collection (samples go stale after 30 minutes, so an
 *   hourly cadence left realtime providers ineligible for part of every hour)
 * - daily 03:30 UTC: encrypted authoritative daily backup to R2 main prefix
 * - daily 03:15 UTC: existing /api/cron/maintenance (plus Vercel daily cron)
 *
 * Wrangler vars/secrets required:
 *   APP_BASE_URL (var)         e.g. https://chatmesh-staging-cloud.vercel.app
 *   CHATMESH_TASK_SECRET
 *   CRON_SECRET
 *
 * Cron: *\/15 * * * *
 */
async function callJson(url, options) {
  const res = await fetch(url, options);
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = { ok: false, error: "non_json_response", status: res.status };
  }
  return { status: res.status, body };
}

async function postTask(env, task, trigger) {
  const base = (env.APP_BASE_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("APP_BASE_URL is not configured");
  return callJson(`${base}/api/chatmesh/tasks`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.CHATMESH_TASK_SECRET || ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ task, trigger }),
  });
}

async function callMaintenance(env) {
  const base = (env.APP_BASE_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("APP_BASE_URL is not configured");
  return callJson(`${base}/api/cron/maintenance`, {
    method: "GET",
    headers: { authorization: `Bearer ${env.CRON_SECRET || ""}` },
  });
}

export async function runSchedule(env, at = new Date()) {
  const minute = at.getUTCMinutes();
  const hour = at.getUTCHours();
  const results = [];

  // Every 15 minutes: retry pending outbox + check backup freshness.
  results.push({ job: "outbox", ...(await postTask(env, "outbox", "cf-cron-15m")) });
  results.push({
    job: "freshness",
    ...(await postTask(env, "freshness", "cf-cron-15m")),
  });

  // Every 15 minutes: quota collection. Provider samples are marked stale
  // after 30 minutes and stale samples make providers ineligible (admission
  // "stop"); hourly collection left realtime unavailable for ~30 minutes of
  // every hour. 15-minute cadence keeps samples fresh with 2x headroom.
  results.push({ job: "quota", ...(await postTask(env, "quota", "cf-cron-15m")) });

  // Daily 03:15 UTC: maintenance cleanup.
  if (hour === 3 && minute === 15) {
    results.push({ job: "maintenance", ...(await callMaintenance(env)) });
  }

  // Daily 03:30 UTC: authoritative encrypted daily backup.
  if (hour === 3 && minute >= 30 && minute < 45) {
    results.push({
      job: "backup",
      ...(await postTask(env, "backup", "cf-cron-daily")),
    });
  }

  for (const result of results) {
    if (result.status >= 400 || result.body?.ok === false) {
      console.error("chatmesh-scheduler-failure", JSON.stringify(result));
    }
  }
  return results;
}

export default {
  async scheduled(event, env, ctx) {
    const at = new Date(event.scheduledTime || Date.now());
    ctx.waitUntil(runSchedule(env, at));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "chatmesh-cloud-scheduler" });
    }
    // Manual trigger for operator verification; protected by task secret.
    const auth = request.headers.get("authorization") || "";
    if (auth !== `Bearer ${env.CHATMESH_TASK_SECRET || ""}`) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const task = url.searchParams.get("task") || "freshness";
    const result = await postTask(env, task, "cf-manual");
    return Response.json(result.body, { status: result.status });
  },
};

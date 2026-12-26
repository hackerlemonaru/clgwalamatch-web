import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getInfrastructureSnapshot } from "@/lib/chatmesh/infra/snapshot";
import { Panel, Stat } from "../_ui";
import { InfrastructureAutoRefresh } from "./auto-refresh";

export const dynamic = "force-dynamic";

function fmt(value: number | null | undefined, suffix = ""): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value}${suffix}`;
}

function age(value: number | null | undefined): string {
  if (value === null || value === undefined) return "never";
  if (value < 60) return `${value}s ago`;
  if (value < 3600) return `${Math.round(value / 60)}m ago`;
  if (value < 86_400) return `${Math.round(value / 3600)}h ago`;
  return `${Math.round(value / 86_400)}d ago`;
}

function shortDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}

export default async function InfrastructurePage() {
  const session = await getAdminSession();
  if (!session) return null;

  const snap = await getInfrastructureSnapshot();
  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "admin_view",
    details: { surface: "infrastructure" },
  });

  const nova = snap.nova;
  const telemetryNodes = snap.nodes.filter((node) => node.telemetry);

  return (
    <div className="flex flex-col gap-4">
      <InfrastructureAutoRefresh seconds={15} />
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl">Infrastructure</h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            NOVA telemetry, provider quota, backups and zero-cost capacity. Sanitized
            server-side view; auto-refreshes every 15s. Generated{" "}
            {shortDate(snap.generatedAt)}.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="NOVA availability"
          value={nova?.online ? "online" : "offline / stale"}
          note={
            nova
              ? `telemetry ${age(nova.ageSeconds)} · ${nova.observedState ?? "unknown"}`
              : "no telemetry yet"
          }
        />
        <Stat
          label="Available RAM"
          value={
            nova?.nova?.availableMiB !== undefined ? `${nova.nova.availableMiB} MiB` : "—"
          }
          note={
            nova?.nova
              ? `swap ${fmt(nova.nova.swapUsedMiB as number, " MiB")} · ${String(nova.nova.mode)}`
              : "—"
          }
        />
        <Stat
          label="Pressure (mem/io/cpu)"
          value={
            nova?.nova
              ? `${nova.nova.memoryPsi}/${nova.nova.ioPsi}/${nova.nova.cpuPsi}%`
              : "—"
          }
          note={
            nova?.system ? `CPU ${fmt(nova.system.cpuTempC as number | null, "°C")}` : "—"
          }
        />
        <Stat
          label="Outbox backlog"
          value={snap.outbox.pending}
          note={`${snap.outbox.retrying} retrying · oldest ${age(snap.outbox.oldestAgeSeconds)}`}
        />
        <Stat
          label="Database"
          value={snap.database.reachable ? "up" : "down"}
          note={`${fmt(snap.database.latencyMs, " ms")} · pool max ${snap.database.pool.max}`}
        />
        <Stat
          label="Gateway connections"
          value={
            nova?.gateway?.connections !== undefined
              ? String(nova.gateway.connections)
              : "—"
          }
          note={nova?.gateway ? `RSS ${fmt(nova.gateway.rssMiB as number, " MiB")}` : "—"}
        />
        <Stat
          label="Checkpoint backup"
          value={snap.backups.checkpointStale ? "stale" : "fresh"}
          note={age(snap.backups.checkpointAgeSeconds)}
        />
        <Stat
          label="Daily backup"
          value={snap.backups.dailyStale ? "stale" : "fresh"}
          note={age(snap.backups.dailyAgeSeconds)}
        />
      </div>

      <Panel title="NOVA laptop telemetry">
        {!nova ? (
          <p className="text-[12px] text-[var(--color-muted)]">
            No telemetry received yet from the NOVA node agent.
          </p>
        ) : (
          <div className="grid gap-3 text-[12px] sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <p className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-muted)] uppercase">
                NOVA controller
              </p>
              <p className="mt-1">
                mode {String(nova.nova?.mode)} · defer optional jobs{" "}
                <b>{String(nova.nova?.deferOptionalJobs)}</b>
              </p>
              <p>
                reduce new workloads <b>{String(nova.nova?.reduceNewWorkloads)}</b>
              </p>
              <p className="text-[var(--color-muted)]">
                observed {nova.observedState} ({nova.recommendationReason})
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-muted)] uppercase">
                Host
              </p>
              <p className="mt-1">
                load {fmt(nova.system?.load1 as number)} /{" "}
                {nova.system?.cpuCount ? `${nova.system.cpuCount} threads` : "—"}
              </p>
              <p>
                RAM avail {fmt(nova.system?.ramAvailableMiB as number, " MiB")} /{" "}
                {fmt(nova.system?.ramTotalMiB as number, " MiB")}
              </p>
              <p>
                disk free {fmt(nova.system?.diskFreeGiB as number, " GiB")} · up{" "}
                {age(nova.system?.uptimeSeconds as number)}
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-muted)] uppercase">
                Hardware &amp; network
              </p>
              <p className="mt-1">
                SMART {String(nova.hardware?.smartHealth ?? "unknown")}
              </p>
              <p>
                temp {fmt(nova.hardware?.temperatureC as number | null, "°C")} · CRC{" "}
                {fmt(nova.hardware?.crcErrors as number | null)}
              </p>
              <p>
                latency {fmt(nova.network?.latencyMs as number | null, " ms")} · gateway{" "}
                {nova.network?.gatewayReachable ? "reachable" : "unreachable"}
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-muted)] uppercase">
                Workloads
              </p>
              {nova.workloads.length === 0 ? (
                <p className="mt-1 text-[var(--color-muted)]">none reported</p>
              ) : (
                <ul className="mt-1 flex flex-col gap-0.5">
                  {nova.workloads.map((item) => (
                    <li key={item.name}>
                      {item.name}: <b>{item.status}</b>
                      {item.detail ? (
                        <span className="text-[var(--color-muted)]">
                          {" "}
                          · {item.detail}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Registered provider instances">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[920px] text-left text-[11px]">
            <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
              <tr>
                <th className="py-1.5 pr-3">Instance</th>
                <th className="py-1.5 pr-3">Roles</th>
                <th className="py-1.5 pr-3">State</th>
                <th className="py-1.5 pr-3">Admission</th>
                <th className="py-1.5 pr-3">Worst usage</th>
                <th className="py-1.5 pr-3">Est. exhaustion</th>
                <th className="py-1.5 pr-3">Capacity / reserves</th>
                <th className="py-1.5 pr-3">Workloads</th>
                <th className="py-1.5">Replaceable</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-line)]">
              {snap.nodes.map((node) => {
                const worst = [...node.quota].sort(
                  (a, b) => (b.usageRatio ?? -1) - (a.usageRatio ?? -1),
                )[0];
                return (
                  <tr key={node.id} className="align-top">
                    <td className="py-2 pr-3">
                      <span className="font-semibold">{node.name}</span>
                      <div className="text-[var(--color-muted)]">
                        {node.kind} · p{node.priority} · {node.region ?? "global"}
                        {node.endpointHost ? ` · ${node.endpointHost}` : ""}
                      </div>
                      <div className="text-[var(--color-muted)]">
                        {node.ownerApproved ? "owner approved" : "not approved"}
                        {node.telemetryAgeSeconds !== null
                          ? ` · telemetry ${age(node.telemetryAgeSeconds)}`
                          : ""}
                      </div>
                    </td>
                    <td className="py-2 pr-3">{node.roles.join(", ")}</td>
                    <td className="py-2 pr-3 font-semibold">{node.state}</td>
                    <td className="py-2 pr-3 font-semibold">{node.admission}</td>
                    <td className="py-2 pr-3 tabular-nums">
                      {worst && worst.usageRatio !== null
                        ? `${Math.round(worst.usageRatio * 1000) / 10}% ${worst.dimension}`
                        : worst
                          ? `unknown ${worst.dimension}`
                          : "—"}
                      {worst ? (
                        <div className="text-[var(--color-muted)]">
                          {fmt(worst.used, "")} / {fmt(worst.limit)} {worst.source}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3">
                      {worst?.estimatedExhaustion
                        ? shortDate(worst.estimatedExhaustion)
                        : "—"}
                      {worst?.forecastDays !== null &&
                      worst?.forecastDays !== undefined ? (
                        <div className="text-[var(--color-muted)]">
                          {Math.round(worst.forecastDays * 10) / 10} days
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {worst && worst.usableRemaining !== null
                        ? `usable ${Math.round(worst.usableRemaining * 100) / 100} · reserve ${
                            Math.round(worst.limit * 0.2 * 100) / 100
                          }`
                        : "—"}
                      {worst?.resetsAt ? (
                        <div className="text-[var(--color-muted)]">
                          resets {shortDate(worst.resetsAt)}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3">
                      {node.workloads.length ? node.workloads.join("; ") : "—"}
                    </td>
                    <td className="py-2">{node.replacementEligible ? "yes" : "no"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {telemetryNodes.length > 0 ? (
          <p className="mt-2 text-[10px] text-[var(--color-muted)]">
            Telemetry rows stored for {telemetryNodes.map((node) => node.name).join(", ")}
            .
          </p>
        ) : null}
      </Panel>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title="Backups">
          <ul className="flex flex-col gap-1.5 text-[12px]">
            {snap.backups.latest.length === 0 ? (
              <li className="text-[var(--color-muted)]">No backup runs recorded.</li>
            ) : (
              snap.backups.latest.map((row) => (
                <li key={row.kind} className="flex justify-between gap-3">
                  <span>
                    <b>{row.kind}</b>{" "}
                    <span className="text-[var(--color-muted)]">
                      {row.status} · {age(row.ageSeconds)}
                      {row.sizeBytes !== null ? ` · ${row.sizeBytes} bytes` : ""}
                    </span>
                  </span>
                  <span className="text-[10px] text-[var(--color-muted)]">
                    {shortDate(row.finishedAt)}
                  </span>
                </li>
              ))
            )}
          </ul>
          <p className="mt-2 text-[11px] text-[var(--color-muted)]">
            Outbox published in 24h: {snap.outbox.published24h}. Database pool: max{" "}
            {snap.database.pool.max}, idle {snap.database.pool.idleSeconds}s, statement
            timeout {snap.database.pool.statementTimeoutMs}ms.
          </p>
        </Panel>

        <Panel title="Quota detail">
          <div className="max-h-[260px] overflow-y-auto">
            <ul className="flex flex-col gap-2 text-[11px]">
              {snap.nodes
                .filter((node) => node.quota.length > 0)
                .map((node) => (
                  <li key={node.id}>
                    <p className="font-semibold">{node.name}</p>
                    {node.quota.map((q) => (
                      <p key={q.dimension} className="text-[var(--color-muted)]">
                        {q.dimension}: {q.used ?? "unknown"}/{q.limit} ({q.source},{" "}
                        {q.level}) · usable{" "}
                        {q.usableRemaining === null
                          ? "unknown"
                          : Math.round(q.usableRemaining * 100) / 100}
                        {q.resetsAt ? ` · resets ${shortDate(q.resetsAt)}` : ""}
                      </p>
                    ))}
                  </li>
                ))}
            </ul>
          </div>
        </Panel>
      </div>

      <Panel title="Zero-cost capacity estimates (assumptions, not guarantees)">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-[11px]">
            <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
              <tr>
                <th className="py-1.5 pr-3">DAU</th>
                <th className="py-1.5 pr-3">Messages / month</th>
                <th className="py-1.5 pr-3">Realtime msgs / month</th>
                <th className="py-1.5 pr-3">Peak concurrent</th>
                <th className="py-1.5 pr-3">DB storage / month</th>
                <th className="py-1.5 pr-3">Months to DB full</th>
                <th className="py-1.5 pr-3">Neon CU-h / month</th>
                <th className="py-1.5 pr-3">Backup GB</th>
                <th className="py-1.5 pr-3">Laptop RAM</th>
                <th className="py-1.5">Bottlenecks</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-line)]">
              {snap.capacity.map((row) => (
                <tr key={row.dau}>
                  <td className="py-1.5 pr-3 font-semibold">{row.dau}</td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {row.messagesPerMonth.toLocaleString("en-IN")}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {row.realtimeMessagesPerMonth.toLocaleString("en-IN")}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {row.peakConcurrent} / {row.realtimeConnectionCapacity}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">{row.dbStorageGbMonth} GB</td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {row.monthsUntilDbStorageFull}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {row.neonComputeHoursPerMonth}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">{row.backupStorageGb} GB</td>
                  <td className="py-1.5 pr-3 tabular-nums">{row.laptopRamMiB} MiB</td>
                  <td className="py-1.5">{row.bottlenecks.join(", ") || "none"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[10px] text-[var(--color-muted)]">
          Model assumptions: 20 messages/DAU/day, 3 realtime events per message, 20% peak
          concurrent, 1 KiB DB per message, 2 Neon projects with 100 CU-h and 0.5 GB each,
          two Ably apps + one Supabase Realtime project, 10 GB R2. Blocking bottlenecks
          need a replacement or degradation plan before that scale.
        </p>
      </Panel>
    </div>
  );
}

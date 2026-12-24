import { canonicalDatabaseHost } from "@/lib/chatmesh/safety/database-identity";

type EnvLike = Record<string, string | undefined>;

function parsePostgresUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("database_url_invalid");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("database_url_invalid_protocol");
  }
  return url;
}

function targetKey(raw: string): string {
  const url = parsePostgresUrl(raw);
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  return `${canonicalDatabaseHost(url.hostname)}:${url.port || "5432"}/${database}`;
}

/**
 * Accepts an explicit pooled endpoint only when it resolves to the same
 * canonical host and database as the direct endpoint. This stops a mistyped
 * env var from silently sending an application workload to another tenant.
 */
export function resolvePooledRuntimeUrl(input: {
  directUrl?: string | null;
  pooledUrl?: string | null;
  label: string;
}): string {
  const direct = input.directUrl?.trim() ?? "";
  const pooled = input.pooledUrl?.trim() ?? "";
  if (!pooled) return direct;
  parsePostgresUrl(pooled);
  if (direct) {
    parsePostgresUrl(direct);
    if (targetKey(direct) !== targetKey(pooled)) {
      throw new Error(`pooled_url_target_mismatch:${input.label}`);
    }
  }
  return pooled;
}

export function isPooledConnectionUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return /-pooler(?=\.)/i.test(parsePostgresUrl(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Runtime URL for the control database. `DATABASE_URL` stays direct for
 * migrations, backup/restore and session-dependent scripts. The application
 * uses `DATABASE_POOL_URL` when configured and valid.
 */
export function controlRuntimeDatabaseUrl(env: EnvLike = process.env): string {
  return resolvePooledRuntimeUrl({
    directUrl: env.DATABASE_URL,
    pooledUrl: env.DATABASE_POOL_URL,
    label: "control",
  });
}

const NODE_POOLED_ENV_BY_NAME: Array<[RegExp, string]> = [
  [/a3b|a3-b/i, "CHAT_NEON_POOLED_DATABASE_URL_3B"],
  [/a2/i, "CHAT_NEON_POOLED_DATABASE_URL_2"],
  [/a3/i, "CHAT_NEON_POOLED_DATABASE_URL_3"],
];

/**
 * Runtime URL for a DatabaseMesh node. Pooled URLs are opt-in by explicit
 * env/config reference; when unset the direct URL is used (for example on
 * loopback test databases and non-Neon providers).
 */
export function nodeRuntimeDatabaseUrl(input: {
  id: string;
  name: string;
  directUrl: string;
  config?: Record<string, unknown>;
  env?: EnvLike;
}): string {
  const env = input.env ?? process.env;
  const config = input.config ?? {};
  const candidates: string[] = [];
  const configured = config.pooledDatabaseUrlEnv;
  if (typeof configured === "string" && configured.trim()) {
    candidates.push(configured.trim());
  }
  let poolMap: Record<string, unknown> | null = null;
  if (env.CHATMESH_DB_POOL_URLS) {
    try {
      const parsed = JSON.parse(env.CHATMESH_DB_POOL_URLS) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        poolMap = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error("chatmesh_db_pool_urls_invalid_json");
    }
  }
  const mapped = poolMap?.[input.id] ?? poolMap?.[input.name];
  if (typeof mapped === "string" && mapped.trim()) candidates.push(mapped.trim());
  for (const [pattern, envName] of NODE_POOLED_ENV_BY_NAME) {
    if (pattern.test(input.name) && env[envName]?.trim()) {
      candidates.push(envName);
    }
  }
  let pooledUrl: string | null = null;
  for (const candidate of candidates) {
    const envName = /^[A-Z0-9_]+$/.test(candidate) ? candidate : null;
    const value = envName ? env[envName]?.trim() : candidate;
    if (!value) continue;
    parsePostgresUrl(value);
    pooledUrl = value;
    break;
  }
  return resolvePooledRuntimeUrl({
    directUrl: input.directUrl,
    pooledUrl,
    label: `node:${input.name}`,
  });
}

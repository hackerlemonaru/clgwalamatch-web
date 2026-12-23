/** Shared resolver for chat-store node database URLs (never returns secrets in output). */
export type ClusterNodeUrlRow = {
  id: string;
  name: string;
  config?: Record<string, unknown> | null;
  secret_ref?: string | null;
  endpoint?: string | null;
};

export function resolveClusterNodeUrl(
  row: ClusterNodeUrlRow,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const envNodes = env.CHATMESH_DB_NODES;
  if (envNodes) {
    try {
      const parsed = JSON.parse(envNodes) as Array<{
        id?: string;
        name?: string;
        url?: string;
      }>;
      const hit = parsed.find(
        (item) => item.id === row.id || item.name === row.name || item.name === row.id,
      );
      if (hit?.url && /^postgres(ql)?:\/\//i.test(hit.url)) return hit.url;
    } catch {
      // fall through
    }
  }
  const config = (row.config ?? {}) as Record<string, unknown>;
  const candidates = [
    config.databaseUrlEnv,
    config.urlEnv,
    config.connectionStringEnv,
    row.secret_ref,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const key of candidates) {
    const value = env[key];
    if (value && /^postgres(ql)?:\/\//i.test(value)) return value;
  }
  if (row.endpoint && /^postgres(ql)?:\/\//i.test(row.endpoint)) return row.endpoint;
  const name = row.name.toLowerCase();
  const fallbackKeys = [
    name.includes("a3b") || name.includes("a3-b") ? "CHAT_NEON_DATABASE_URL_3B" : null,
    name.includes("a2") ? "CHAT_NEON_DATABASE_URL_2" : null,
    name.includes("a3") || name.includes("a-3") ? "CHAT_NEON_DATABASE_URL_3" : null,
  ].filter((value): value is string => Boolean(value));
  for (const key of fallbackKeys) {
    const value = env[key];
    if (value && /^postgres(ql)?:\/\//i.test(value)) return value;
  }
  return null;
}

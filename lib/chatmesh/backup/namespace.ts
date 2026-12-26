/**
 * B95 backup namespace isolation.
 *
 * Production, cloud-staging and NOVA-staging artifacts must never share a
 * retention prefix. New writes are bound to the source database role and
 * environment; legacy laptop-staging objects can still be read, but cloud
 * staging is pinned to backups/chatmesh/cloud-staging.
 */
export type BackupNamespace = "production" | "cloud-staging" | "nova-staging" | "test";

export const BACKUP_PREFIXES: Record<BackupNamespace, string> = {
  production: "backups/chatmesh/prod",
  "cloud-staging": "backups/chatmesh/cloud-staging",
  "nova-staging": "backups/chatmesh/nova-staging",
  test: "backups/chatmesh/test",
};

export function normalizePrefix(prefix: string | undefined | null): string {
  return (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
}

export function namespaceFromPrefix(prefix: string): BackupNamespace | null {
  const p = normalizePrefix(prefix);
  if (!p) return null;
  if (p === BACKUP_PREFIXES.production || p === "backups/chatmesh") return "production";
  if (p === BACKUP_PREFIXES["cloud-staging"] || p.endsWith("/cloud-staging")) {
    return "cloud-staging";
  }
  if (
    p === BACKUP_PREFIXES["nova-staging"] ||
    p.endsWith("/nova-staging") ||
    p.endsWith("/laptop-staging")
  ) {
    return "nova-staging";
  }
  if (p === BACKUP_PREFIXES.test || p.endsWith("/test")) return "test";
  return null;
}

export function resolveBackupNamespace(input: {
  role: string;
  environment?: string | null;
  configuredPrefix?: string | null;
  /** Existing NOVA service used laptop-staging; allow reading/reusing it. */
  allowLegacyLaptopStaging?: boolean;
}): { namespace: BackupNamespace; prefix: string; legacy: boolean } {
  const configured = normalizePrefix(input.configuredPrefix);
  const env = (input.environment ?? "").toLowerCase();
  const declaredNamespace = (process.env.CHATMESH_BACKUP_NAMESPACE ?? "").toLowerCase();
  const allowed: BackupNamespace[] =
    declaredNamespace === "production" ||
    declaredNamespace === "cloud-staging" ||
    declaredNamespace === "nova-staging"
      ? [declaredNamespace]
      : [];

  if (input.role === "production") {
    if (configured && configured !== BACKUP_PREFIXES.production) {
      throw new Error("backup_namespace_production_prefix_mismatch");
    }
    if (allowed.length > 0 && !allowed.includes("production")) {
      throw new Error("backup_namespace_role_mismatch");
    }
    return { namespace: "production", prefix: BACKUP_PREFIXES.production, legacy: false };
  }

  if (input.role === "loopback") {
    if (configured.startsWith("backups/chatmesh/prod")) {
      throw new Error("backup_namespace_loopback_cannot_target_production_prefix");
    }
    if (configured && namespaceFromPrefix(configured) === "production") {
      throw new Error("backup_namespace_loopback_cannot_target_production_prefix");
    }
    return {
      namespace: "test",
      prefix:
        configured && namespaceFromPrefix(configured) === "test"
          ? configured
          : BACKUP_PREFIXES.test,
      legacy: false,
    };
  }

  if (input.role === "staging") {
    const ns = namespaceFromPrefix(configured);
    if (!configured) {
      const fallback: BackupNamespace =
        env.includes("nova") || env.includes("laptop") ? "nova-staging" : "cloud-staging";
      return { namespace: fallback, prefix: BACKUP_PREFIXES[fallback], legacy: false };
    }
    if (ns === "production" || ns === null) {
      throw new Error("backup_namespace_staging_prefix_not_isolated");
    }
    if (ns === "test") throw new Error("backup_namespace_staging_cannot_use_test_prefix");
    if (allowed.length > 0 && !allowed.includes(ns)) {
      throw new Error("backup_namespace_env_mismatch");
    }
    if (configured.endsWith("/laptop-staging")) {
      if (!input.allowLegacyLaptopStaging) {
        throw new Error("backup_namespace_legacy_prefix_use_nova-staging");
      }
      return { namespace: "nova-staging", prefix: configured, legacy: true };
    }
    if (ns === "cloud-staging") {
      if (env.includes("nova") || env.includes("laptop")) {
        throw new Error("backup_namespace_cloud_prefix_with_nova_environment");
      }
      return {
        namespace: "cloud-staging",
        prefix: BACKUP_PREFIXES["cloud-staging"],
        legacy: false,
      };
    }
    if (ns === "nova-staging") {
      return {
        namespace: "nova-staging",
        prefix: BACKUP_PREFIXES["nova-staging"],
        legacy: false,
      };
    }
    throw new Error("backup_namespace_unresolved");
  }

  throw new Error(`backup_namespace_unknown_role:${input.role}`);
}

/** Only keys inside the exact daily/checkpoint namespace may be listed/deleted. */
export function isKeyWithinNamespace(
  key: string,
  prefix: string,
  folder: "daily" | "checkpoints",
): boolean {
  const root = `${normalizePrefix(prefix)}/${folder}/`;
  if (!key.startsWith(root)) return false;
  if (key.includes("..") || key.includes("\\")) return false;
  return key.length > root.length;
}

export function assertKeyWithinNamespace(
  key: string,
  prefix: string,
  folder: "daily" | "checkpoints",
): void {
  if (!isKeyWithinNamespace(key, prefix, folder)) {
    throw new Error("backup_key_outside_namespace");
  }
}

/** Source manifest identity must agree with the destination namespace. */
export function sourceMatchesDestination(input: {
  sourceEnvironment?: string | null;
  sourcePrefix?: string | null;
  destinationPrefix: string;
}): boolean {
  if (!input.sourcePrefix) return false;
  const source = namespaceFromPrefix(input.sourcePrefix);
  const destination = namespaceFromPrefix(input.destinationPrefix);
  if (!source || !destination || source !== destination) return false;
  const env = (input.sourceEnvironment ?? "").toLowerCase();
  if (destination === "cloud-staging")
    return env === "staging" || env === "cloud-staging";
  if (destination === "nova-staging") return env === "staging" || env === "nova-staging";
  if (destination === "production") return env === "production" || env === "prod";
  return true;
}

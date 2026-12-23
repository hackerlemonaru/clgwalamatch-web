/**
 * Mandatory database target validation for administrative and test scripts.
 *
 * Safety rules:
 * - Classify the target before its first mutation. A production-like URL is
 *   rejected before any connection unless explicit production authorization is
 *   present in the environment.
 * - Unknown remote cloud databases fail closed. Only loopback databases and
 *   explicitly known staging database URLs/hosts are allowed without production
 *   authorization.
 * - After classification, connect read-only and validate the live database
 *   identity (database name, role, server version, database oid, postmaster
 *   start). The database comment can mark an environment (`chatmesh:environment=production`).
 * - Missing ChatMesh tables are never used as a protection mechanism: a wrong
 *   target must be rejected before the first mutation/query.
 *
 * Explicit production mutation authorization requires all of:
 *   CHATMESH_ALLOW_PRODUCTION_MUTATION=1
 *   CHATMESH_PRODUCTION_AUTHORIZATION=I_AUTHORIZE_CHATMESH_PRODUCTION_MUTATION
 *   CHATMESH_PRODUCTION_OPERATOR=<operator id>
 *   CHATMESH_PRODUCTION_OPERATION=<exact operation name passed by the script>
 *
 * Credentials are never printed or included in errors.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import postgres from "postgres";

export const PRODUCTION_ALLOW_ENV = "CHATMESH_ALLOW_PRODUCTION_MUTATION";
export const PRODUCTION_AUTHORIZATION_ENV = "CHATMESH_PRODUCTION_AUTHORIZATION";
export const PRODUCTION_OPERATOR_ENV = "CHATMESH_PRODUCTION_OPERATOR";
export const PRODUCTION_OPERATION_ENV = "CHATMESH_PRODUCTION_OPERATION";
export const PRODUCTION_AUTHORIZATION_CONFIRMATION =
  "I_AUTHORIZE_CHATMESH_PRODUCTION_MUTATION";

export type DatabaseTargetRole = "loopback" | "staging" | "production" | "unknown";

export type DatabaseUrlIdentity = {
  hostname: string;
  canonicalHost: string;
  port: string;
  database: string;
  username: string;
  loopback: boolean;
};

export type DatabaseTargetClassification = {
  urlIdentity: DatabaseUrlIdentity;
  role: DatabaseTargetRole;
  production: boolean;
  productionReasons: string[];
  stagingAllowlistReasons: string[];
};

export type LiveDatabaseIdentity = {
  database: string;
  role: string;
  serverAddr: string;
  serverPort: number | null;
  serverVersionNum: number;
  databaseOid: string;
  environmentMarker: string | null;
  fingerprint: string;
};

export type DatabaseTargetValidation = {
  classification: DatabaseTargetClassification;
  identity: LiveDatabaseIdentity;
  productionAuthorized: boolean;
  operation: string;
};

type EnvMap = Record<string, string | undefined>;

function parseEnvFile(path: string, env: EnvMap): EnvMap {
  if (!existsSync(path)) return {};
  const out: EnvMap = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // Only fill missing values from the file; process env wins.
    if (env[key] === undefined) out[key] = value;
  }
  return out;
}

function readFileEnv(envFilePath: string): EnvMap {
  return parseEnvFile(envFilePath, {});
}

/** Removes Neon's `-pooler` suffix so direct and pooled URLs match. */
export function canonicalDatabaseHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .replace(/-pooler(?=\.[^.]+\.)/, "");
}

export function isLoopbackDatabaseHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function parseDatabaseUrlIdentity(raw: string): DatabaseUrlIdentity {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("database_target_invalid_url");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("database_target_invalid_protocol");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (!database) throw new Error("database_target_missing_database_name");
  return {
    hostname: url.hostname,
    canonicalHost: canonicalDatabaseHost(url.hostname),
    port: url.port || "5432",
    database,
    username: decodeURIComponent(url.username || "unknown"),
    loopback: isLoopbackDatabaseHost(url.hostname),
  };
}

type Reference = { canonicalHost: string; database: string | null };

function referencesFromUrls(urls: Array<string | undefined>): Reference[] {
  const refs: Reference[] = [];
  for (const raw of urls) {
    if (!raw || !/^postgres(ql)?:\/\//i.test(raw.trim())) continue;
    try {
      const identity = parseDatabaseUrlIdentity(raw.trim());
      refs.push({ canonicalHost: identity.canonicalHost, database: identity.database });
    } catch {
      // Ignore malformed reference values; fail closed classification rejects
      // the actual target if it is not allowlisted.
    }
  }
  return refs;
}

function listValues(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function hasProductionMarker(identity: DatabaseUrlIdentity): string | null {
  // Host markers are checked for remote hosts only; loopback test databases may
  // contain "production" in a test database name only if explicitly treated as
  // production below, which is intentionally forbidden.
  const hostTokens = identity.canonicalHost.split(/[.-]/);
  if (hostTokens.some((label) => /^(prod|production|live)$/.test(label))) {
    return "host_marker";
  }
  if (/(^|[_-])(prod|production)($|[_-])/i.test(identity.database)) {
    return "database_marker";
  }
  if (/proud-wind|clgwalamatch/i.test(identity.hostname) && !identity.loopback) {
    return "production_host_marker";
  }
  return null;
}

export function classifyDatabaseTarget(
  rawUrl: string,
  options: { env?: EnvMap; envFilePath?: string } = {},
): DatabaseTargetClassification {
  const env = options.env ?? process.env;
  const envFilePath = options.envFilePath ?? ".env.local";
  const fileEnv = readFileEnv(envFilePath);
  const effective = { ...fileEnv, ...env };
  const urlIdentity = parseDatabaseUrlIdentity(rawUrl);

  const productionRefs = referencesFromUrls([
    env.CHAT_PRODUCTION_DATABASE_URL,
    env.PRODUCTION_DATABASE_URL,
    // `.env.local` is the production application configuration in this repo.
    // Read the raw file value, never the caller's DATABASE_URL override: a
    // staging script legitimately sets DATABASE_URL to a staging database.
    fileEnv.DATABASE_URL,
    effective.CHAT_PRODUCTION_DATABASE_URL,
  ]);
  const productionHosts = listValues(
    env.CHAT_PRODUCTION_DB_HOSTS ?? effective.CHAT_PRODUCTION_DB_HOSTS,
  );

  const productionReasons: string[] = [];
  for (const ref of productionRefs) {
    if (
      ref.canonicalHost === urlIdentity.canonicalHost &&
      (ref.database === null || ref.database === urlIdentity.database)
    ) {
      productionReasons.push("matches_production_reference");
      break;
    }
  }
  if (productionHosts.includes(urlIdentity.canonicalHost)) {
    productionReasons.push("matches_production_host_allowlist");
  }
  const marker = hasProductionMarker(urlIdentity);
  if (marker) productionReasons.push(marker);
  if (
    (env.CHATMESH_ENVIRONMENT ?? effective.CHATMESH_ENVIRONMENT ?? "").toLowerCase() ===
    "production"
  ) {
    productionReasons.push("environment_marker_production");
  }

  const stagingUrls = [
    env.CHAT_CLOUD_STAGING_DATABASE_URL,
    env.CHAT_STAGING_DATABASE_URL,
    env.CHAT_NEON_DATABASE_URL_2,
    env.CHAT_NEON_DATABASE_URL_3B,
    env.CHAT_NEON_DATABASE_URL_3,
    effective.CHAT_CLOUD_STAGING_DATABASE_URL,
    effective.CHAT_STAGING_DATABASE_URL,
    effective.CHAT_NEON_DATABASE_URL_2,
    effective.CHAT_NEON_DATABASE_URL_3B,
  ];
  const stagingRefs = referencesFromUrls(stagingUrls);
  const stagingHosts = new Set([
    ...listValues(env.CHATMESH_DB_ALLOWED_HOSTS ?? effective.CHATMESH_DB_ALLOWED_HOSTS),
    ...listValues(
      env.CHAT_DBMESH_DRILL_ALLOWED_HOSTS ?? effective.CHAT_DBMESH_DRILL_ALLOWED_HOSTS,
    ),
  ]);
  const stagingAllowlistReasons: string[] = [];
  for (const ref of stagingRefs) {
    if (ref.canonicalHost === urlIdentity.canonicalHost) {
      stagingAllowlistReasons.push("matches_configured_staging_database");
      break;
    }
  }
  if (
    stagingHosts.has(urlIdentity.canonicalHost) ||
    stagingHosts.has(urlIdentity.hostname)
  ) {
    stagingAllowlistReasons.push("matches_explicit_staging_host_allowlist");
  }

  let role: DatabaseTargetRole;
  if (productionReasons.length > 0) role = "production";
  else if (urlIdentity.loopback) role = "loopback";
  else if (stagingAllowlistReasons.length > 0) role = "staging";
  else role = "unknown";

  return {
    urlIdentity,
    role,
    production: role === "production",
    productionReasons,
    stagingAllowlistReasons,
  };
}

export function productionAuthorizationStatus(input: {
  env?: EnvMap;
  operation: string;
}): { authorized: boolean; failures: string[] } {
  const env = input.env ?? process.env;
  const failures: string[] = [];
  if (env[PRODUCTION_ALLOW_ENV] !== "1") failures.push(`${PRODUCTION_ALLOW_ENV}=1`);
  if (env[PRODUCTION_AUTHORIZATION_ENV] !== PRODUCTION_AUTHORIZATION_CONFIRMATION) {
    failures.push(`${PRODUCTION_AUTHORIZATION_ENV}=confirmation phrase`);
  }
  if (!env[PRODUCTION_OPERATOR_ENV] || !env[PRODUCTION_OPERATOR_ENV]!.trim()) {
    failures.push(`${PRODUCTION_OPERATOR_ENV}=<operator>`);
  }
  if (env[PRODUCTION_OPERATION_ENV] !== input.operation) {
    failures.push(`${PRODUCTION_OPERATION_ENV}=${input.operation}`);
  }
  return { authorized: failures.length === 0, failures };
}

function safeTargetLabel(identity: DatabaseUrlIdentity): string {
  return `${identity.hostname}:${identity.port}/${identity.database}`;
}

function assertNoCredentials(text: string): void {
  // Defensive: error messages must never include a password or token.
  if (/:\/\/[^/\s:@]+:[^/\s@]+@/.test(text)) {
    throw new Error("database_target_error_redaction_violation");
  }
}

export async function probeDatabaseIdentity(
  rawUrl: string,
  options: { env?: EnvMap } = {},
): Promise<LiveDatabaseIdentity> {
  const env = options.env ?? process.env;
  const sql = postgres(rawUrl, {
    max: 1,
    connect_timeout: 10,
    idle_timeout: 2,
    prepare: false,
    onnotice: () => undefined,
    connection: { statement_timeout: 5000 },
  });
  try {
    const rows = await sql<
      {
        database: string;
        role: string;
        server_addr: string;
        server_port: number | null;
        server_version_num: string;
        database_oid: string;
        environment_marker: string | null;
        postmaster_start: string;
      }[]
    >`
      select current_database()::text as database,
             current_user::text as role,
             coalesce(inet_server_addr()::text, 'local') as server_addr,
             inet_server_port() as server_port,
             current_setting('server_version_num') as server_version_num,
             (select oid::text from pg_database where datname = current_database()) as database_oid,
             shobj_description((select oid from pg_database where datname = current_database()), 'pg_database') as environment_marker,
             pg_postmaster_start_time()::text as postmaster_start
    `;
    const row = rows[0];
    if (!row) throw new Error("database_identity_empty");
    const markerMatch = (row.environment_marker ?? "").match(
      /chatmesh:environment=([a-z0-9_-]+)/i,
    );
    const fingerprint = createHash("sha256")
      .update(
        [
          env.CHAT_DATABASE_FINGERPRINT_SALT ?? "chatmesh-db-identity",
          row.database,
          row.database_oid,
          row.server_version_num,
          row.postmaster_start,
        ].join("|"),
      )
      .digest("hex")
      .slice(0, 16);
    return {
      database: row.database,
      role: row.role,
      serverAddr: row.server_addr,
      serverPort: row.server_port === null ? null : Number(row.server_port),
      serverVersionNum: Number(row.server_version_num),
      databaseOid: row.database_oid,
      environmentMarker: markerMatch?.[1]?.toLowerCase() ?? null,
      fingerprint,
    };
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

export async function assertDatabaseTarget(input: {
  url: string | undefined;
  operation: string;
  /** Set false only for a genuinely read-only operation; default is mutation. */
  mutation?: boolean;
  connect?: boolean;
  env?: EnvMap;
  envFilePath?: string;
}): Promise<DatabaseTargetValidation> {
  const env = input.env ?? process.env;
  const operation = input.operation;
  const mutation = input.mutation !== false;
  if (!input.url || !input.url.trim()) {
    throw new Error(`database_target_missing:${operation}`);
  }
  const classification = classifyDatabaseTarget(input.url, {
    env,
    envFilePath: input.envFilePath,
  });
  const target = safeTargetLabel(classification.urlIdentity);

  const envIsProduction = (env.CHATMESH_ENVIRONMENT ?? "").toLowerCase() === "production";
  if (classification.production || envIsProduction) {
    if (mutation) {
      const auth = productionAuthorizationStatus({ env, operation });
      if (!auth.authorized) {
        const message = `production_mutation_blocked:${operation}:${target}:missing=${auth.failures.join("|")}`;
        assertNoCredentials(message);
        throw new Error(message);
      }
    } else {
      // Read-only production validation still requires an operator identity so
      // accidental probes do not silently touch production.
      if (!env[PRODUCTION_OPERATOR_ENV]?.trim()) {
        const message = `production_read_blocked:${operation}:${target}:missing=${PRODUCTION_OPERATOR_ENV}`;
        assertNoCredentials(message);
        throw new Error(message);
      }
    }
  } else if (classification.role === "unknown") {
    const message = `database_target_blocked_unclassified_cloud_target:${operation}:${target}`;
    assertNoCredentials(message);
    throw new Error(message);
  }

  const productionAuth =
    classification.production &&
    productionAuthorizationStatus({ env, operation }).authorized;

  if (input.connect === false) {
    // Pure classification path for unit tests; no live identity available.
    return {
      classification,
      identity: {
        database: classification.urlIdentity.database,
        role: "unvalidated",
        serverAddr: "unvalidated",
        serverPort: null,
        serverVersionNum: 0,
        databaseOid: "",
        environmentMarker: null,
        fingerprint: "",
      },
      productionAuthorized: productionAuth,
      operation,
    };
  }

  let identity: LiveDatabaseIdentity;
  try {
    identity = await probeDatabaseIdentity(input.url, { env });
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 120) : "probe_failed";
    const message = `database_identity_probe_failed:${operation}:${target}:${detail}`;
    assertNoCredentials(message);
    throw new Error(message);
  }

  if (identity.database !== classification.urlIdentity.database) {
    throw new Error(
      `database_identity_mismatch:${operation}:expected_database=${classification.urlIdentity.database}:actual_database=${identity.database}`,
    );
  }
  if (identity.environmentMarker === "production" && !classification.production) {
    // The live database self-identifies as production even if its URL looked
    // like a staging alias. Fail closed before the caller mutates anything.
    const auth = productionAuthorizationStatus({ env, operation });
    if (mutation && !auth.authorized) {
      throw new Error(
        `production_mutation_blocked:${operation}:${target}:live_identity_production:missing=${auth.failures.join("|")}`,
      );
    }
    classification.role = "production";
    classification.production = true;
    classification.productionReasons.push("live_identity_production_marker");
  }

  return {
    classification,
    identity,
    productionAuthorized:
      classification.production &&
      productionAuthorizationStatus({ env, operation }).authorized,
    operation,
  };
}

/** Validates every target before the caller performs its first mutation. */
export async function assertDatabaseTargets(input: {
  targets: Array<{ label: string; url: string | undefined }>;
  operation: string;
  mutation?: boolean;
  connect?: boolean;
  env?: EnvMap;
}): Promise<DatabaseTargetValidation[]> {
  const seen = new Set<string>();
  const results: DatabaseTargetValidation[] = [];
  for (const target of input.targets) {
    const validation = await assertDatabaseTarget({
      url: target.url,
      operation: input.operation,
      mutation: input.mutation,
      connect: input.connect,
      env: input.env,
    });
    const key = `${validation.classification.urlIdentity.canonicalHost}/${validation.classification.urlIdentity.database}`;
    if (seen.has(key)) {
      throw new Error(`database_target_duplicate:${input.operation}:${target.label}`);
    }
    seen.add(key);
    results.push(validation);
  }
  return results;
}

export function describeDatabaseTarget(validation: DatabaseTargetValidation): string {
  return `${validation.operation}:${validation.classification.urlIdentity.hostname}/${validation.classification.urlIdentity.database} (${validation.classification.role}, fp=${validation.identity.fingerprint || "n/a"})`;
}

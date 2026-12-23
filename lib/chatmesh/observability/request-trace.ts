/**
 * Request-level trace for cloud endpoints.
 *
 * Captures bounded, non-sensitive timing and classification fields only.
 * Never records credentials, cookies, query parameters, message bodies or
 * private media. One JSON line is emitted per traced request by the route.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/observability/logger";

export type RequestTrace = {
  requestId: string;
  endpoint: string;
  startedAt: number;
  authMs: number | null;
  authOk: boolean | null;
  dbNode: string | null;
  placementMs: number | null;
  placementCount: number;
  poolWaitMs: number;
  sqlExecMs: number;
  queryMs: number;
  queryCount: number;
  lockWaitMs: number | null;
  sqlErrorClass: string | null;
  status: number | null;
  errorCode: string | null;
  dispatchContention: number;
  backgroundDispatchMs: number | null;
  contentFree: true;
};

type QueryToken = {
  id: number;
  textKey: string;
  trace: RequestTrace;
  startedAt: number;
  dispatchedAt: number | null;
  ended?: boolean;
};

const globalForTrace = globalThis as unknown as {
  __cwmTraceStore?: AsyncLocalStorage<RequestTrace>;
  __cwmTraceQueries?: Map<string, QueryToken[]>;
  __cwmTraceQuerySeq?: number;
};

function store(): AsyncLocalStorage<RequestTrace> {
  if (!globalForTrace.__cwmTraceStore) {
    globalForTrace.__cwmTraceStore = new AsyncLocalStorage<RequestTrace>();
  }
  return globalForTrace.__cwmTraceStore;
}

function pendingQueries(): Map<string, QueryToken[]> {
  if (!globalForTrace.__cwmTraceQueries) {
    globalForTrace.__cwmTraceQueries = new Map();
  }
  return globalForTrace.__cwmTraceQueries;
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,80}$/;

export function currentRequestTrace(): RequestTrace | null {
  return store().getStore() ?? null;
}

export function runWithRequestTrace<T>(
  input: { endpoint: string; requestId?: string | null },
  fn: (trace: RequestTrace) => Promise<T>,
): Promise<T> {
  const requestId =
    input.requestId && SAFE_REQUEST_ID.test(input.requestId)
      ? input.requestId
      : randomUUID();
  const trace: RequestTrace = {
    requestId,
    endpoint: input.endpoint,
    startedAt: performance.now(),
    authMs: null,
    authOk: null,
    dbNode: null,
    placementMs: null,
    placementCount: 0,
    poolWaitMs: 0,
    sqlExecMs: 0,
    queryMs: 0,
    queryCount: 0,
    lockWaitMs: null,
    sqlErrorClass: null,
    status: null,
    errorCode: null,
    dispatchContention: 0,
    backgroundDispatchMs: null,
    contentFree: true,
  };
  return store().run(trace, () => fn(trace));
}

export function recordAuthMs(trace: RequestTrace | null, ms: number, ok: boolean): void {
  if (!trace) return;
  trace.authMs = round(ms);
  trace.authOk = ok;
}

export function recordPlacement(
  trace: RequestTrace | null,
  ms: number,
  nodeId?: string | null,
): void {
  if (!trace) return;
  trace.placementMs = round((trace.placementMs ?? 0) + ms);
  trace.placementCount += 1;
  if (nodeId) trace.dbNode = nodeId;
}

export function recordDbNode(
  trace: RequestTrace | null,
  nodeId: string | null | undefined,
): void {
  if (trace && nodeId) trace.dbNode = nodeId;
}

export function recordDispatchContention(trace: RequestTrace | null): void {
  if (trace) trace.dispatchContention += 1;
}

export function recordBackgroundDispatch(trace: RequestTrace | null, ms: number): void {
  if (!trace) return;
  trace.backgroundDispatchMs = round((trace.backgroundDispatchMs ?? 0) + ms);
}

export function setTraceOutcome(
  trace: RequestTrace | null,
  status: number,
  errorCode?: string | null,
): void {
  if (!trace) return;
  trace.status = status;
  trace.errorCode = errorCode ? String(errorCode).slice(0, 80) : null;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Start timing a driver query that belongs to the current request trace. */
export function traceQueryStart(text: string): QueryToken | null {
  const trace = currentRequestTrace();
  if (!trace) return null;
  const map = pendingQueries();
  if (map.size > 256) map.clear();
  const key = traceQueryKey(text);
  const token: QueryToken = {
    id: (globalForTrace.__cwmTraceQuerySeq =
      (globalForTrace.__cwmTraceQuerySeq ?? 0) + 1),
    textKey: key,
    trace,
    startedAt: performance.now(),
    dispatchedAt: null,
  };
  const list = map.get(key) ?? [];
  list.push(token);
  map.set(key, list);
  return token;
}

/** Called by the driver debug hook once a connection is assigned to the query. */
export function traceQueryDispatched(text: string): void {
  const map = pendingQueries();
  const list = map.get(traceQueryKey(text));
  if (!list || list.length === 0) return;
  const token = list.find((item) => item.dispatchedAt === null) ?? list[0];
  if (!token || token.dispatchedAt !== null) return;
  const now = performance.now();
  token.dispatchedAt = now;
  token.trace.poolWaitMs += now - token.startedAt;
}

export function traceQueryEnd(token: QueryToken | null, error?: unknown): void {
  if (!token || token.ended) return;
  token.ended = true;
  const now = performance.now();
  const map = pendingQueries();
  const list = map.get(token.textKey);
  if (list) {
    const index = list.indexOf(token);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) map.delete(token.textKey);
  }
  const total = now - token.startedAt;
  token.trace.queryMs += total;
  token.trace.queryCount += 1;
  if (token.dispatchedAt !== null) {
    token.trace.sqlExecMs += now - token.dispatchedAt;
  } else {
    token.trace.poolWaitMs += total;
  }
  if (error) {
    const classified = classifySqlError(error, total);
    token.trace.sqlErrorClass = classified.className;
    if (classified.lockWaitMs !== null) {
      token.trace.lockWaitMs = round(
        (token.trace.lockWaitMs ?? 0) + classified.lockWaitMs,
      );
    }
  }
}

const PG_CLASSES: Record<string, string> = {
  "23505": "unique_violation",
  "23503": "foreign_key_violation",
  "23502": "not_null_violation",
  "22P02": "invalid_text_representation",
  "40001": "serialization_failure",
  "40P01": "deadlock_detected",
  "55P03": "lock_not_available",
  "57014": "query_canceled_or_timeout",
  "53300": "too_many_connections",
  "08000": "connection_exception",
  "08003": "connection_does_not_exist",
  "08006": "connection_failure",
  "57P01": "admin_shutdown",
  "57P03": "cannot_connect_now",
};

/** Classifies errors without logging SQL text, params, credentials or content. */
export function classifySqlError(
  error: unknown,
  elapsedMs = 0,
): { className: string; lockWaitMs: number | null } {
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown };
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  const message = typeof candidate?.message === "string" ? candidate.message : "";
  const causeMessage =
    candidate?.cause instanceof Error
      ? candidate.cause.message
      : typeof (candidate?.cause as { message?: unknown })?.message === "string"
        ? String((candidate?.cause as { message?: unknown }).message)
        : "";
  const combined = `${message} ${causeMessage}`;
  if (/lock_timeout|lock timeout|could not obtain lock/i.test(combined)) {
    return { className: "lock_timeout", lockWaitMs: elapsedMs };
  }
  if (/statement timeout|query canceled|57014/i.test(combined) || code === "57014") {
    return { className: "statement_timeout", lockWaitMs: null };
  }
  if (
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|CONNECTION_/i.test(combined) ||
    /^08/.test(code)
  ) {
    return { className: `connection:${code || "network"}`, lockWaitMs: null };
  }
  if (code in PG_CLASSES) {
    return { className: `pg:${code}:${PG_CLASSES[code]}`, lockWaitMs: null };
  }
  if (code) return { className: `sql:${code}`, lockWaitMs: null };
  if (/timeout/i.test(combined)) return { className: "timeout", lockWaitMs: null };
  return { className: "sql_unknown", lockWaitMs: null };
}

/** Logs one sanitized structured line for the completed request. */
export function emitRequestTrace(trace: RequestTrace): void {
  const durationMs = round(performance.now() - trace.startedAt);
  logger.info("request_trace", {
    requestId: trace.requestId,
    endpoint: trace.endpoint,
    durationMs,
    authMs: trace.authMs,
    authOk: trace.authOk,
    dbNode: trace.dbNode,
    placementMs: trace.placementMs,
    placementCount: trace.placementCount,
    poolWaitMs: round(trace.poolWaitMs),
    sqlExecMs: round(trace.sqlExecMs),
    queryMs: round(trace.queryMs),
    queryCount: trace.queryCount,
    lockWaitMs: trace.lockWaitMs,
    sqlErrorClass: trace.sqlErrorClass,
    status: trace.status,
    errorCode: trace.errorCode,
    backgroundDispatchMs: trace.backgroundDispatchMs,
    dispatchContention: trace.dispatchContention,
    contentFree: true,
  });
}

/**
 * Wraps a postgres.js client's `unsafe()` queries with request-trace timing.
 * Driver debug hooks call traceQueryDispatched(queryText) when a pooled
 * connection is assigned, separating pool wait from SQL execution.
 */
export function instrumentPostgresClient<
  T extends { unsafe: (...args: never[]) => unknown },
>(sqlClient: T): T {
  const target = sqlClient as unknown as {
    unsafe: (...args: unknown[]) => {
      then?: (...args: unknown[]) => unknown;
      handle?: () => unknown;
      __cwmTraceToken?: QueryToken | null;
    };
  };
  if ((target as unknown as { __cwmTraceWrapped?: boolean }).__cwmTraceWrapped) {
    return sqlClient;
  }
  const originalUnsafe = target.unsafe;
  target.unsafe = function wrappedUnsafe(...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : "";
    const token = traceQueryStart(text);
    const query = originalUnsafe.apply(target, args);
    if (!token || !query || typeof query !== "object") {
      if (token) traceQueryEnd(token);
      return query;
    }
    query.__cwmTraceToken = token;
    const originalThen = query.then;
    if (typeof originalThen === "function") {
      query.then = function tracedThen(onFulfilled?: unknown, onRejected?: unknown) {
        const fulfilled =
          typeof onFulfilled === "function"
            ? (value: unknown) => {
                traceQueryEnd(token, undefined);
                return (onFulfilled as (v: unknown) => unknown)(value);
              }
            : (value: unknown) => {
                traceQueryEnd(token, undefined);
                return value;
              };
        const rejected =
          typeof onRejected === "function"
            ? (error: unknown) => {
                traceQueryEnd(token, error);
                return (onRejected as (e: unknown) => unknown)(error);
              }
            : (error: unknown) => {
                traceQueryEnd(token, error);
                throw error;
              };
        return originalThen.call(query, fulfilled, rejected);
      };
    }
    return query;
  } as typeof target.unsafe;
  (target as unknown as { __cwmTraceWrapped?: boolean }).__cwmTraceWrapped = true;
  return sqlClient;
}

/** Key used by the driver debug hook; kept short and never logged. */
export function traceQueryKey(text: string): string {
  return text.slice(0, 2048);
}

/**
 * Authenticated client for the NOVA ComputeMesh companion daemon.
 *
 * B100: actual application jobs submit through the daemon's loopback-only,
 * bearer-authenticated /tasks interface and poll /tasks/:id. The token is read
 * from a file (COMPUTEMESH_TOKEN_FILE) or env and is never logged. Non-loopback
 * URLs are refused unless explicitly allowed for a private-LAN deployment.
 */
import { existsSync, readFileSync } from "node:fs";

export type ComputeMeshTask = {
  id: string;
  workload: string;
  status: "queued" | "offered" | "executing" | "completed" | "failed" | "cancelled";
  attempts: number;
  maxAttempts: number;
  deadlineAt: number;
  availableAt: number;
  leaseUntil: number | null;
  fencingToken: string | null;
  error: string | null;
  result: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
};

export type ComputeMeshStatus = {
  connected?: boolean;
  admission?: { admitted?: boolean; state?: string; reasons?: string[] };
  queue?: Record<string, number>;
  phoneDevice?: Record<string, unknown>;
  lastHeartbeatAt?: string | null;
  lastVerifiedWorkload?: Record<string, unknown> | null;
  limits?: Record<string, unknown>;
  [key: string]: unknown;
};

export type ComputeMeshRunResult<T = Record<string, unknown>> = {
  taskId: string;
  workload: string;
  result: T;
  enqueueMs: number;
  waitMs: number;
  totalMs: number;
};

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export class ComputeMeshClient {
  readonly baseUrl: string;
  private readonly tokenFile: string;
  private readonly explicitToken: string;
  private cachedToken: string | null = null;

  constructor(
    options: {
      baseUrl?: string;
      token?: string;
      tokenFile?: string;
      allowNonLoopback?: boolean;
    } = {},
  ) {
    const raw =
      options.baseUrl ?? process.env.COMPUTEMESH_DAEMON_URL ?? "http://127.0.0.1:47810";
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("computemesh_client_invalid_protocol");
    }
    const allow =
      options.allowNonLoopback ?? process.env.COMPUTEMESH_ALLOW_NON_LOOPBACK === "1";
    if (!isLoopbackHost(url.hostname) && !allow) {
      throw new Error("computemesh_client_refuses_non_loopback_without_opt_in");
    }
    this.baseUrl = url.toString().replace(/\/$/, "");
    this.tokenFile = options.tokenFile ?? process.env.COMPUTEMESH_TOKEN_FILE ?? "";
    this.explicitToken = options.token ?? process.env.COMPUTEMESH_TOKEN ?? "";
  }

  private token(): string {
    if (this.cachedToken) return this.cachedToken;
    if (this.explicitToken.length >= 16) {
      this.cachedToken = this.explicitToken;
      return this.cachedToken;
    }
    if (this.tokenFile && existsSync(this.tokenFile)) {
      const read = readFileSync(this.tokenFile, "utf8").trim();
      if (read.length >= 16) {
        this.cachedToken = read;
        return read;
      }
    }
    throw new Error("computemesh_client_token_missing");
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = 10_000,
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token()}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error =
        body && typeof body === "object" && "error" in body
          ? String((body as { error?: unknown }).error).slice(0, 100)
          : `http_${response.status}`;
      throw new Error(`computemesh_daemon_error:${response.status}:${error}`);
    }
    return body as T;
  }

  async health(): Promise<{ ok: boolean; phoneConnected?: boolean; queued?: number }> {
    return this.request("/health");
  }

  async status(): Promise<ComputeMeshStatus> {
    const body = await this.request<{ ok: boolean; status: ComputeMeshStatus }>(
      "/status",
    );
    return body.status;
  }

  async admitted(): Promise<{
    ok: boolean;
    reason: string | null;
    status: ComputeMeshStatus | null;
  }> {
    try {
      const status = await this.status();
      if (!status.connected) return { ok: false, reason: "phone_not_connected", status };
      if (status.admission?.admitted !== true) {
        return {
          ok: false,
          reason: `admission_denied:${(status.admission?.reasons ?? ["missing"]).join(",")}`,
          status,
        };
      }
      return { ok: true, reason: null, status };
    } catch (error) {
      return {
        ok: false,
        reason:
          error instanceof Error ? error.message.slice(0, 100) : "daemon_unreachable",
        status: null,
      };
    }
  }

  async enqueue(input: {
    workload: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    deadlineMs?: number;
    maxAttempts?: number;
  }): Promise<{ task: ComputeMeshTask; duplicate: boolean; enqueueMs: number }> {
    const started = performance.now();
    const body = await this.request<{
      ok: boolean;
      task: ComputeMeshTask;
      duplicate: boolean;
    }>(
      "/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          workload: input.workload,
          payload: input.payload,
          idempotencyKey: input.idempotencyKey.slice(0, 120),
          deadlineAt: Date.now() + Math.max(1_000, input.deadlineMs ?? 30_000),
          ...(input.maxAttempts ? { maxAttempts: input.maxAttempts } : {}),
        }),
      },
      15_000,
    );
    return {
      task: body.task,
      duplicate: Boolean(body.duplicate),
      enqueueMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  async getTask(taskId: string): Promise<ComputeMeshTask | null> {
    try {
      const body = await this.request<{ ok: boolean; task: ComputeMeshTask }>(
        `/tasks/${encodeURIComponent(taskId)}`,
        {},
        5_000,
      );
      return body.task;
    } catch (error) {
      if (String(error).includes("computemesh_daemon_error:404")) return null;
      throw error;
    }
  }

  async cancel(taskId: string): Promise<void> {
    await this.request(
      `/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: "POST" },
      5_000,
    ).catch(() => undefined);
  }

  async run<T = Record<string, unknown>>(input: {
    workload: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    deadlineMs?: number;
    maxAttempts?: number;
    pollMs?: number;
  }): Promise<ComputeMeshRunResult<T>> {
    const started = performance.now();
    const enqueued = await this.enqueue(input);
    const taskId = enqueued.task.id;
    const deadlineAt = enqueued.task.deadlineAt;
    const pollMs = Math.max(25, input.pollMs ?? 100);
    for (;;) {
      const task = await this.getTask(taskId);
      if (!task) throw new Error("computemesh_task_disappeared");
      if (task.status === "completed") {
        const totalMs = Math.round((performance.now() - started) * 100) / 100;
        return {
          taskId,
          workload: task.workload,
          result: (task.result ?? {}) as T,
          enqueueMs: enqueued.enqueueMs,
          waitMs: Math.round((totalMs - enqueued.enqueueMs) * 100) / 100,
          totalMs,
        };
      }
      if (task.status === "failed" || task.status === "cancelled") {
        throw new Error(`computemesh_task_${task.status}:${task.error ?? "unknown"}`);
      }
      if (Date.now() > deadlineAt) {
        await this.cancel(taskId);
        if (Date.now() > deadlineAt + 2_000) {
          throw new Error("computemesh_task_deadline_exceeded");
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

export function computeMeshClientFromEnv(
  options: { baseUrl?: string } = {},
): ComputeMeshClient | null {
  if (process.env.COMPUTEMESH_OFFLOAD !== "1") return null;
  const token =
    process.env.COMPUTEMESH_TOKEN ??
    (process.env.COMPUTEMESH_TOKEN_FILE && existsSync(process.env.COMPUTEMESH_TOKEN_FILE)
      ? readFileSync(process.env.COMPUTEMESH_TOKEN_FILE, "utf8").trim()
      : "");
  if (!token && !process.env.COMPUTEMESH_TOKEN_FILE) return null;
  try {
    return new ComputeMeshClient(options);
  } catch {
    return null;
  }
}

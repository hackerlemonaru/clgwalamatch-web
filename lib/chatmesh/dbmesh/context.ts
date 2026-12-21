import { AsyncLocalStorage } from "node:async_hooks";

/** Per-operation writer authority (partition, epoch and optional bounded lease). */
export type WriterContext = {
  partitionKey: string;
  epoch: number;
  /** Fencing token issued by the control placement (optional in legacy/tests). */
  fencingToken?: string | null;
  /** Authority lease expiry in epoch milliseconds from the control plane. */
  authorityValidUntil?: number | null;
};

const globalForWriter = globalThis as unknown as {
  __cwmWriterContext?: AsyncLocalStorage<WriterContext>;
};
function store(): AsyncLocalStorage<WriterContext> {
  if (!globalForWriter.__cwmWriterContext) {
    globalForWriter.__cwmWriterContext = new AsyncLocalStorage<WriterContext>();
  }
  return globalForWriter.__cwmWriterContext;
}

export function withWriterContext<T>(context: WriterContext, fn: () => T): T {
  return store().run(context, fn);
}

export function currentWriterContext(): WriterContext | undefined {
  return store().getStore();
}

/** Falls back to the deployment env only when no mesh context is active. */
export function effectiveWriterContext(): WriterContext {
  const active = store().getStore();
  if (active) return active;
  return {
    partitionKey: process.env.CHATMESH_PARTITION ?? "default",
    epoch: Math.max(1, Math.trunc(Number(process.env.CHATMESH_WRITER_EPOCH ?? 1) || 1)),
  };
}

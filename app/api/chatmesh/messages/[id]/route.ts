import { after } from "next/server";
import { jsonError, jsonResult, readJson, requireChatUser } from "@/lib/chatmesh/http";
import {
  deleteChatMessage,
  editChatMessage,
  hideChatMessage,
} from "@/lib/chatmesh/core/service";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Edit a message with an optional expected revision (optimistic concurrency). */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const body = await readJson(request);
  if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
  const input = body as Record<string, unknown>;

  const result = await editChatMessage(auth.userId, {
    messageId: id,
    body: typeof input.body === "string" ? input.body : "",
    expectedRevision:
      typeof input.expectedRevision === "number" ? input.expectedRevision : undefined,
  });
  if (result.ok) {
    after(async () => {
      await dispatchOutbox({ limit: 20 }).catch(() => undefined);
    });
  }
  return jsonResult(result);
}

/**
 * DELETE with `{ scope: "me" }` hides the message for the caller only;
 * anything else (or no body) is delete-for-everyone and requires the sender.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  let scope = "everyone";
  try {
    const body = (await request.json()) as { scope?: unknown } | null;
    if (body && body.scope === "me") scope = "me";
  } catch {
    // No body: delete for everyone.
  }

  const result =
    scope === "me"
      ? await hideChatMessage(auth.userId, { messageId: id })
      : await deleteChatMessage(auth.userId, { messageId: id });

  if (!result.ok) return jsonResult(result);
  after(async () => {
    await dispatchOutbox({ limit: 20 }).catch(() => undefined);
  });
  return jsonResult({ ok: true as const, data: { messageId: id, scope } });
}

import { and, eq, inArray, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { adminApiGuard, adminRequestIp, getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { pairCombinations } from "@/lib/admin/pairs";
import { getDb } from "@/lib/db";
import {
  anonQueue,
  calls,
  matches,
  mediaOrphans,
  messages,
  profiles,
  sessions,
  users,
} from "@/lib/db/schema";
import { deleteObject } from "@/lib/storage/r2";
import {
  enqueueMatchMediaDeletion,
  enqueueObjectDeletion,
  ensureConversation,
} from "@/lib/chatmesh/core/chat";
import { processDeletionJobs } from "@/lib/media/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set_status"),
    userId: z.string().min(1),
    status: z.enum(["active", "frozen", "banned"]),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("set_suspect"),
    userId: z.string().min(1),
    suspect: z.boolean(),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("de_match"),
    matchId: z.string().uuid(),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("create_matches"),
    userIds: z.array(z.string().min(1)).min(2).max(50),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("delete_message"),
    messageId: z.string().uuid(),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("edit_message"),
    messageId: z.string().uuid(),
    body: z.string().trim().min(1).max(2000),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("clean_orphan"),
    orphanId: z.string().uuid(),
    reason: z.string().trim().min(3).max(500),
  }),
]);

function notFound() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
}

export async function POST(request: Request) {
  const blocked = await adminApiGuard(request, { mutation: true });
  if (blocked) return blocked;

  const session = await getAdminSession();
  if (!session) return notFound();

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: "Check the form and try again." },
      { status: 400 },
    );
  }

  const db = getDb();
  const input = parsed.data;
  const ip = adminRequestIp(request);
  const adminEmail = session.user.email;

  if (input.action === "set_status") {
    const [target] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1);
    if (!target) return notFound();

    await db
      .update(users)
      .set({ accountStatus: input.status })
      .where(eq(users.id, input.userId));

    if (input.status !== "active") {
      // Sign the account out everywhere and stop anything in flight.
      await db.delete(sessions).where(eq(sessions.userId, input.userId));
      await db
        .update(calls)
        .set({ status: "missed", endedAt: new Date() })
        .where(
          and(
            or(eq(calls.callerId, input.userId), eq(calls.calleeId, input.userId)),
            inArray(calls.status, ["ringing", "active"]),
          ),
        );
      if (input.status === "banned") {
        await db.delete(anonQueue).where(eq(anonQueue.userId, input.userId));
      }
    }

    await writeAdminAudit({
      adminEmail,
      action: "set_status",
      targetUserId: input.userId,
      details: { status: input.status, reason: input.reason },
      ip,
    });

    return NextResponse.json({ ok: true, data: { status: input.status } });
  }

  if (input.action === "set_suspect") {
    const [target] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1);
    if (!target) return notFound();

    await db
      .insert(profiles)
      .values({
        userId: input.userId,
        lookingFor: "see-where-it-goes",
        suspect: input.suspect,
      })
      .onConflictDoUpdate({
        target: profiles.userId,
        set: { suspect: input.suspect },
      });

    await writeAdminAudit({
      adminEmail,
      action: "set_suspect",
      targetUserId: input.userId,
      details: { suspect: input.suspect, reason: input.reason },
      ip,
    });

    return NextResponse.json({ ok: true, data: { suspect: input.suspect } });
  }

  if (input.action === "de_match") {
    const [match] = await db
      .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
      .from(matches)
      .where(eq(matches.id, input.matchId))
      .limit(1);
    if (!match) return notFound();

    await db.transaction(async (tx) => {
      await enqueueMatchMediaDeletion(tx, {
        matchId: match.id,
        actorId: "admin",
        reason: "admin de_match",
      });
      await tx.delete(matches).where(eq(matches.id, match.id));
    });
    void processDeletionJobs(10).catch(() => undefined);

    await writeAdminAudit({
      adminEmail,
      action: "de_match",
      targetUserId: match.userA,
      details: {
        matchId: match.id,
        userA: match.userA,
        userB: match.userB,
        reason: input.reason,
      },
      ip,
    });

    return NextResponse.json({ ok: true, data: { matchId: match.id } });
  }

  if (input.action === "create_matches") {
    const ids = [...new Set(input.userIds)].sort();
    if (ids.length < 2) {
      return NextResponse.json(
        { ok: false, code: "VALIDATION_FAILED", message: "Pick at least two people." },
        { status: 400 },
      );
    }

    const people = await db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, ids));
    if (people.length !== ids.length) {
      return NextResponse.json(
        {
          ok: false,
          code: "VALIDATION_FAILED",
          message: "Someone in that list no longer exists.",
        },
        { status: 400 },
      );
    }

    const pairs = pairCombinations(ids);

    const created: { userA: string; userB: string }[] = [];
    for (const pair of pairs) {
      const row = await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(matches)
          .values({ ...pair, source: "admin" })
          .onConflictDoNothing({ target: [matches.userA, matches.userB] })
          .returning({ id: matches.id });
        if (inserted) {
          await ensureConversation(tx, {
            matchId: inserted.id,
            userA: pair.userA,
            userB: pair.userB,
          });
        }
        return inserted ?? null;
      });
      if (row) created.push(pair);
    }

    await writeAdminAudit({
      adminEmail,
      action: "create_matches",
      details: {
        userIds: ids,
        created: created.length,
        skipped: pairs.length - created.length,
        reason: input.reason,
      },
      ip,
    });

    return NextResponse.json({
      ok: true,
      data: { created: created.length, skipped: pairs.length - created.length },
    });
  }

  if (input.action === "delete_message" || input.action === "edit_message") {
    const [message] = await db
      .select({
        id: messages.id,
        matchId: messages.matchId,
        sender: messages.sender,
        mediaKey: messages.mediaKey,
      })
      .from(messages)
      .where(eq(messages.id, input.messageId))
      .limit(1);
    if (!message) return notFound();

    if (input.action === "delete_message") {
      // Hard delete is an owner permission; the audit row keeps the record.
      // The attachment key is queued for durable deletion in the same tx so a
      // storage failure cannot leave private media behind.
      await db.transaction(async (tx) => {
        if (message.mediaKey) {
          await enqueueObjectDeletion(tx, {
            objectKey: message.mediaKey,
            reason: "admin delete_message",
            userId: message.sender,
            subjectId: message.matchId,
          });
        }
        await tx.delete(messages).where(eq(messages.id, message.id));
      });
      void processDeletionJobs(10).catch(() => undefined);
      await writeAdminAudit({
        adminEmail,
        action: "delete_message",
        targetUserId: message.sender,
        details: {
          messageId: message.id,
          matchId: message.matchId,
          reason: input.reason,
        },
        ip,
      });
    } else {
      await db
        .update(messages)
        .set({ body: input.body, editedAt: new Date() })
        .where(eq(messages.id, message.id));
      await writeAdminAudit({
        adminEmail,
        action: "edit_message",
        targetUserId: message.sender,
        details: {
          messageId: message.id,
          matchId: message.matchId,
          reason: input.reason,
        },
        ip,
      });
    }

    return NextResponse.json({ ok: true, data: { messageId: message.id } });
  }

  if (input.action === "clean_orphan") {
    const [orphan] = await db
      .select({
        id: mediaOrphans.id,
        objectKey: mediaOrphans.objectKey,
        userId: mediaOrphans.userId,
      })
      .from(mediaOrphans)
      .where(eq(mediaOrphans.id, input.orphanId))
      .limit(1);
    if (!orphan) return notFound();

    try {
      await deleteObject(orphan.objectKey);
    } catch (error) {
      return NextResponse.json(
        {
          ok: false,
          code: "DELETE_FAILED",
          message: `Storage still refused: ${String(error).slice(0, 200)}`,
        },
        { status: 502 },
      );
    }

    await db.delete(mediaOrphans).where(eq(mediaOrphans.id, orphan.id));
    await writeAdminAudit({
      adminEmail,
      action: "clean_orphan",
      targetUserId: orphan.userId,
      details: { objectKey: orphan.objectKey, reason: input.reason },
      ip,
    });
    return NextResponse.json({ ok: true, data: { orphanId: orphan.id } });
  }

  return notFound();
}

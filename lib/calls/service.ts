import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { blocks, calls, matches, users } from "@/lib/db/schema";
import {
  callProviders,
  pickProvider,
  providerHealthy,
  providerReport,
  roomFor,
  roomToken,
} from "./providers";

/**
 * Call signalling.
 *
 * Media runs through LiveKit; this module owns only the small state machine
 * around it: ringing → active → ended, plus declined and missed. Both sides
 * poll, because a call has to work on a flaky campus connection without a
 * second socket library, and the chat already polls on the same cadence.
 */

const RING_TIMEOUT_MS = 45_000;
const STALE_AFTER_MS = 2 * 60_000;

export type CallKind = "voice" | "video";
export type CallStatus = "ringing" | "active" | "declined" | "ended" | "missed";

export type CallView = {
  id: string;
  kind: CallKind;
  status: CallStatus;
  role: "caller" | "callee";
  partner: { userId: string; name: string; photo: string | null };
  /** Present while the call can carry media. */
  url: string | null;
  token: string | null;
  provider: string | null;
  createdAt: string;
};

// Qualified by hand: inside a select list drizzle renders a bare column name
// for ${users.id}, which the sub-query then compares against p.user_id.
const photoFor = sql<string | null>`(
  select case when p.url is not null then p.url else '/api/media/' || p.r2_key end
  from photos p where p.user_id = "users"."id" and p.reviewed = true
  order by p.ord, p.created_at limit 1
)`;

export function callsAvailable(): boolean {
  return callProviders().length > 0;
}

export { providerReport };

/** The match, only if this person is in it and neither side blocked the other. */
async function matchParties(
  matchId: string,
  userId: string,
): Promise<{ otherId: string } | null> {
  const [row] = await getDb()
    .select({ userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(
      and(
        eq(matches.id, matchId),
        or(eq(matches.userA, userId), eq(matches.userB, userId)),
      ),
    )
    .limit(1);

  if (!row) return null;
  const otherId = row.userA === userId ? row.userB : row.userA;

  const blocked = await getDb()
    .select({ blocker: blocks.blocker })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blocker, userId), eq(blocks.blocked, otherId)),
        and(eq(blocks.blocker, otherId), eq(blocks.blocked, userId)),
      ),
    )
    .limit(1);

  if (blocked.length > 0) return null;
  return { otherId };
}

async function partnerOf(userId: string) {
  const [row] = await getDb()
    .select({ userId: users.id, name: users.name, photo: photoFor })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? { userId, name: "Someone", photo: null };
}

/** A ring this person never answered is over; write that down once. */
async function expireStale(): Promise<void> {
  await getDb()
    .update(calls)
    .set({ status: "missed", endedAt: new Date() })
    .where(
      and(
        eq(calls.status, "ringing"),
        sql`${calls.createdAt} < now() - interval '45 seconds'`,
      ),
    );
}

async function tokenFor(
  call: { id: string; room: string; providerId: string; providerUrl: string },
  userId: string,
  partnerName: string,
): Promise<{ url: string; token: string; provider: string } | null> {
  const provider =
    callProviders().find((entry) => entry.id === call.providerId) ??
    (await pickProvider(call.providerId));
  if (!provider) return null;
  const token = await roomToken(provider, call.room, userId, partnerName);
  return { url: provider.url, token, provider: provider.id };
}

/**
 * Start a call, or hand back the one already in progress for this match.
 *
 * Reusing an existing ring is what makes a double-tap (and a page refresh
 * during a ring) harmless instead of a second row and a second ring.
 */
export async function startCall(
  matchId: string,
  userId: string,
  kind: CallKind,
  avoid?: string | null,
): Promise<{ ok: true; call: CallView } | { ok: false; code: string; message: string }> {
  const parties = await matchParties(matchId, userId);
  if (!parties) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "That conversation isn’t available.",
    };
  }

  await expireStale();

  const [open] = await getDb()
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.matchId, matchId),
        inArray(calls.status, ["ringing", "active"]),
        sql`${calls.createdAt} > now() - interval '2 minutes'`,
      ),
    )
    .limit(1);

  const partner = await partnerOf(parties.otherId);

  if (open) {
    const role = open.callerId === userId ? "caller" : "callee";
    if (role === "callee" && open.status === "ringing") {
      // They are already ringing me; answer that instead of ringing them.
      return { ok: false, code: "INCOMING", message: "They’re already calling you." };
    }
    const media = await tokenFor(open, userId, partner.name);
    if (!media) {
      return {
        ok: false,
        code: "CALLS_UNAVAILABLE",
        message: "Calling is temporarily unavailable. Try again in a minute.",
      };
    }
    return {
      ok: true,
      call: {
        id: open.id,
        kind: open.kind as CallKind,
        status: open.status as CallStatus,
        role,
        partner,
        url: media.url,
        token: media.token,
        provider: media.provider,
        createdAt: open.createdAt.toISOString(),
      },
    };
  }

  const provider = await pickProvider(avoid);
  if (!provider) {
    return {
      ok: false,
      code: "CALLS_UNAVAILABLE",
      message: "Calling is temporarily unavailable. Try again in a minute.",
    };
  }

  const room = roomFor(matchId);
  const [row] = await getDb()
    .insert(calls)
    .values({
      matchId,
      callerId: userId,
      calleeId: parties.otherId,
      kind,
      status: "ringing",
      providerId: provider.id,
      providerUrl: provider.url,
      room,
    })
    .returning();

  if (!row) {
    return { ok: false, code: "CALLS_UNAVAILABLE", message: "Couldn’t start the call." };
  }

  const token = await roomToken(provider, room, userId, "You");

  return {
    ok: true,
    call: {
      id: row.id,
      kind,
      status: "ringing",
      role: "caller",
      partner,
      url: provider.url,
      token,
      provider: provider.id,
      createdAt: row.createdAt.toISOString(),
    },
  };
}

/**
 * Current state of one call. A ring that is still unanswered follows the next
 * healthy project, because nobody has media yet; an active call whose project
 * has stopped answering is ended, never migrated mid-sentence.
 */
export async function readCall(callId: string, userId: string): Promise<CallView | null> {
  // A malformed id would otherwise reach Postgres as a uuid cast error.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callId)) {
    return null;
  }
  await expireStale();

  const [row] = await getDb()
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.id, callId),
        or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
      ),
    )
    .limit(1);

  if (!row) return null;

  const isCaller = row.callerId === userId;
  const role: "caller" | "callee" = isCaller ? "caller" : "callee";
  const partner = await partnerOf(isCaller ? row.calleeId : row.callerId);
  const base: Omit<CallView, "url" | "token" | "provider"> = {
    id: row.id,
    kind: row.kind as CallKind,
    status: row.status as CallStatus,
    role,
    partner,
    createdAt: row.createdAt.toISOString(),
  };

  if (row.status !== "ringing" && row.status !== "active") {
    return { ...base, url: null, token: null, provider: null };
  }

  // Keep the call where it is while that project still answers; move it (and
  // record the move) only when it has genuinely stopped responding.
  const current = callProviders().find((entry) => entry.id === row.providerId) ?? null;
  const currentOk = current ? await providerHealthy(current) : false;

  // A ring has no media yet, so it can move to the spare project and both
  // people simply connect elsewhere. A live call cannot: moving it tears down
  // audio and video that are already flowing. When the project carrying an
  // active call stops answering (a spent key, a paused project), end the call
  // honestly instead of pretending it survived.
  if (row.status === "active" && !currentOk) {
    await getDb()
      .update(calls)
      .set({ status: "ended", endedAt: new Date() })
      .where(and(eq(calls.id, row.id), eq(calls.status, "active")));
    return { ...base, status: "ended", url: null, token: null, provider: null };
  }

  const provider = currentOk ? current : await pickProvider(row.providerId);
  if (!provider) return { ...base, url: null, token: null, provider: null };

  if (provider.id !== row.providerId) {
    await getDb()
      .update(calls)
      .set({
        providerId: provider.id,
        providerUrl: provider.url,
        switchedAt: new Date(),
      })
      .where(eq(calls.id, row.id));
  }

  const token = await roomToken(provider, row.room, userId, partner.name);
  return { ...base, url: provider.url, token, provider: provider.id };
}

export async function answerCall(
  callId: string,
  userId: string,
  action: "accept" | "decline" | "end",
): Promise<{ ok: boolean; status?: CallStatus }> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callId)) {
    return { ok: false };
  }
  const [row] = await getDb()
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.id, callId),
        or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
      ),
    )
    .limit(1);

  if (!row) return { ok: false };

  const isCallee = row.calleeId === userId;

  if (action === "accept") {
    if (!isCallee || row.status !== "ringing") return { ok: false };
    await getDb()
      .update(calls)
      .set({ status: "active", answeredAt: new Date() })
      .where(eq(calls.id, callId));
    return { ok: true, status: "active" };
  }

  if (action === "decline") {
    if (!isCallee) return { ok: false };
    await getDb()
      .update(calls)
      .set({ status: "declined", endedAt: new Date() })
      .where(and(eq(calls.id, callId), eq(calls.status, "ringing")));
    return { ok: true, status: "declined" };
  }

  await getDb()
    .update(calls)
    .set({ status: "ended", endedAt: new Date() })
    .where(and(eq(calls.id, callId), inArray(calls.status, ["ringing", "active"])));

  return { ok: true, status: "ended" };
}

/** The newest ring waiting for this person, for the in-app incoming banner. */
export async function pendingCall(userId: string): Promise<CallView | null> {
  await expireStale();

  const [row] = await getDb()
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.calleeId, userId),
        eq(calls.status, "ringing"),
        gt(calls.createdAt, new Date(Date.now() - RING_TIMEOUT_MS)),
      ),
    )
    .orderBy(sql`${calls.createdAt} desc`)
    .limit(1);

  if (!row) return null;

  const caller = await partnerOf(row.callerId);
  return {
    id: row.id,
    kind: row.kind as CallKind,
    status: "ringing",
    role: "callee",
    partner: caller,
    url: null,
    token: null,
    provider: row.providerId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Housekeeping: a call whose row is older than any ring could be is over. */
export async function sweepCalls(): Promise<void> {
  await getDb()
    .update(calls)
    .set({ status: "ended", endedAt: new Date() })
    .where(
      and(
        inArray(calls.status, ["ringing", "active"]),
        sql`${calls.createdAt} < now() - interval '3 hours'`,
      ),
    );
}

export { STALE_AFTER_MS };

import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  real,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Shape of one profile prompt. Stored as jsonb on `profiles.prompts`.
 * Order in the array is the display order.
 */
export type ProfilePrompt = {
  question: string;
  answer: string;
};

export const colleges = pgTable(
  "colleges",
  {
    id: integer("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    state: text("state").notNull(),
    metro: text("metro").notNull(),
    verified: boolean("verified").notNull().default(true),
    studentsApprox: integer("students_approx"),
  },
  (t) => [index("colleges_metro_idx").on(t.metro), index("colleges_name_idx").on(t.name)],
);

/**
 * Canonical user row: it is both the product's `users` table and Better Auth's
 * `user` model (mapped in lib/auth/server.ts). Better Auth owns credentials in
 * `accounts`, so no password hash or google id is duplicated here.
 */
export const users = pgTable(
  "users",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    /** Private. Used only to derive age and to enforce 18+. Never exposed. */
    dob: date("dob", { mode: "string" }),
    /** Set once the server has accepted an 18+ date of birth. */
    ageVerifiedAt: timestamp("age_verified_at", { withTimezone: true }),
    collegeId: integer("college_id").references(() => colleges.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    /** DPDP soft-delete. Purged by cron; discovery excludes non-null. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /**
     * DPDP proof of consent: when this person ticked the signup checkbox. Null
     * for accounts created before the checkbox existed (and for Google
     * signups, where the notice is accepted on the next screen).
     */
    consentAt: timestamp("consent_at", { withTimezone: true }),
    /**
     * Self-described gender, required at registration and on the Google
     * onboarding gate. Null only for accounts created before the field
     * existed; those are asked once before the app opens.
     */
    gender: text("gender"),
    /**
     * Seeded demo profile. Lets the owner wipe all test data with one query
     * (`pnpm db:demo:clean`) before real launch, without touching real users.
     */
    isDemo: boolean("is_demo").notNull().default(false),
    /**
     * Admin moderation state. `frozen` and `banned` block sign-in and hide the
     * profile from discovery; only an admin can move a row back to `active`.
     * The gate reads this on every request (lib/admin/account-status.ts).
     */
    accountStatus: text("account_status").notNull().default("active"),
  },
  (t) => [
    // Portable stand-in for citext: no extension required on any host.
    uniqueIndex("users_email_lower_unique").on(sql`lower(${t.email})`),
    index("users_college_id_idx").on(t.collegeId),
    index("users_deleted_at_idx").on(t.deletedAt),
    check(
      "users_account_status_check",
      sql`${t.accountStatus} in ('active','frozen','banned')`,
    ),
    check(
      "users_gender_check",
      sql`${t.gender} is null or ${t.gender} in ('woman','man','other')`,
    ),
  ],
);

// --- Better Auth tables (model names: session, account, verification) --------

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sessions_token_unique").on(t.token),
    index("sessions_user_id_idx").on(t.userId),
  ],
);

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("accounts_user_id_idx").on(t.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

// --- Product tables ---------------------------------------------------------

export const profiles = pgTable("profiles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  year: smallint("year"),
  branch: text("branch"),
  heightCm: smallint("height_cm"),
  prompts: jsonb("prompts")
    .$type<ProfilePrompt[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  lookingFor: text("looking_for").notNull(),
  /** Preferred age window. Defaults are wide so a new profile isn't empty. */
  ageMin: smallint("age_min").notNull().default(18),
  ageMax: smallint("age_max").notNull().default(45),
  bio: text("bio"),
  /** Wide cover image at the top of the Profile tab. Bucket key, not a URL. */
  bannerKey: text("banner_key"),
  /** Free-form chips shown on the card: "Football", "Filter coffee", … */
  interests: jsonb("interests")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  hometown: text("hometown"),
  /** drinking / smoking / workout / pets — keys, not sentences. */
  lifestyle: jsonb("lifestyle")
    .$type<Record<string, string>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  /** Hostel / PG / Day scholar / With family — the "Living in" chip. */
  living: text("living"),
  /** Admin triage marker only: changes nothing public. */
  suspect: boolean("suspect").notNull().default(false),
  /** Optional game tiles (valorant, bgmi, …). Cap is enforced in the action. */
  games: jsonb("games")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const photos = pgTable(
  "photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    r2Key: text("r2_key").notNull(),
    /** Absolute or app-relative URL for seeded demo photos; null for uploads. */
    url: text("url"),
    ord: smallint("ord").notNull().default(0),
    /** Moderation gate: only reviewed photos make a profile discoverable. */
    reviewed: boolean("reviewed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("photos_user_id_idx").on(t.userId),
    index("photos_user_reviewed_idx").on(t.userId, t.reviewed),
  ],
);

export const likes = pgTable(
  "likes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromUser: text("from_user")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toUser: text("to_user")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    note: varchar("note", { length: 140 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("likes_from_to_unique").on(t.fromUser, t.toUser),
    check("likes_no_self_check", sql`${t.fromUser} <> ${t.toUser}`),
    index("likes_from_user_idx").on(t.fromUser),
    index("likes_to_user_idx").on(t.toUser),
  ],
);

export const matches = pgTable(
  "matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Always the lexicographically smaller user id. */
    userA: text("user_a")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    userB: text("user_b")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** pair (a like-back) | admin (created from the owner console). */
    source: text("source").notNull().default("pair"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("matches_source_check", sql`${t.source} in ('pair','admin')`),
    uniqueIndex("matches_pair_unique").on(t.userA, t.userB),
    check("matches_ordered_pair_check", sql`${t.userA} < ${t.userB}`),
    index("matches_user_b_idx").on(t.userB),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    sender: text("sender")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: varchar("body", { length: 2000 }).notNull(),
    /** "text" | "image" | "audio" — media messages keep the caption in body. */
    kind: text("kind").notNull().default("text"),
    mediaKey: text("media_key"),
    mediaMime: text("media_mime"),
    /** Voice note length, read from the browser recorder. */
    durationMs: integer("duration_ms"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
    /** Stable client-generated message id; makes retries return the same row. */
    clientId: text("client_id"),
    /** Per-conversation contiguous position in the durable event stream. */
    sequence: bigint("sequence", { mode: "number" }),
    /** Bumped on every edit or delete; stale mutations are rejected. */
    revision: integer("revision").notNull().default(1),
  },
  (t) => [
    index("messages_match_created_idx").on(t.matchId, t.createdAt),
    index("messages_match_sequence_idx").on(t.matchId, t.sequence),
    uniqueIndex("messages_client_unique")
      .on(t.matchId, t.sender, t.clientId)
      .where(sql`${t.clientId} is not null`),
    uniqueIndex("messages_match_sequence_unique")
      .on(t.matchId, t.sequence)
      .where(sql`${t.sequence} is not null`),
    index("messages_sender_created_idx").on(t.sender, t.createdAt),
    index("messages_media_key_idx").on(t.mediaKey),
  ],
);

/**
 * ChatMesh ordered event stream. One row per committed change in a
 * conversation, numbered by the conversation's row-locked sequence counter.
 * Existing messages are backfilled by migration 0013 with the same ids.
 */
export const messageEvents = pgTable(
  "message_events",
  {
    eventId: uuid("event_id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    /** message.created | message.edited | message.deleted | message.hidden |
     *  receipt.delivered | receipt.read | conversation.cleared */
    type: text("type").notNull(),
    entityId: uuid("entity_id"),
    actorId: text("actor_id"),
    revision: integer("revision").notNull().default(1),
    /** Minimal, already-authorized event data. Never a partner identity. */
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("message_events_conversation_sequence_unique").on(
      t.conversationId,
      t.sequence,
    ),
    index("message_events_conversation_created_idx").on(t.conversationId, t.createdAt),
  ],
);

/** Per-conversation contiguous event counter. Locked in the write transaction. */
export const conversationStreams = pgTable("conversation_streams", {
  conversationId: uuid("conversation_id")
    .primaryKey()
    .references(() => matches.id, { onDelete: "cascade" }),
  lastSequence: bigint("last_sequence", { mode: "number" }).notNull().default(0),
  minReplaySequence: bigint("min_replay_sequence", { mode: "number" })
    .notNull()
    .default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Bounded inbox projection: one row per member per conversation. Replaces
 * reading all message rows to build the chat list and unread count.
 * lastReadSequence / lastDeliveredSequence are monotonic high watermarks.
 */
export const conversationInbox = pgTable(
  "conversation_inbox",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    lastMessageId: uuid("last_message_id"),
    lastPreview: text("last_preview"),
    lastFromMe: boolean("last_from_me").notNull().default(false),
    lastKind: text("last_kind"),
    unreadCount: integer("unread_count").notNull().default(0),
    lastReadSequence: bigint("last_read_sequence", { mode: "number" })
      .notNull()
      .default(0),
    lastDeliveredSequence: bigint("last_delivered_sequence", { mode: "number" })
      .notNull()
      .default(0),
    revision: integer("revision").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.matchId, t.userId] }),
    index("conversation_inbox_user_activity_idx").on(
      t.userId,
      sql`${t.lastActivityAt} desc`,
    ),
  ],
);

/**
 * Transactional outbox. Inserted in the same transaction as the mutation;
 * workers dispatch it at least once. Realtime delivery is never required for
 * a durable ACK.
 */
export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id"),
    topic: text("topic").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    /** Ownership token: only the worker holding this lease may update the row. */
    leaseToken: uuid("lease_token"),
    dedupeKey: text("dedupe_key"),
    coalescedCount: integer("coalesced_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    index("outbox_events_status_available_idx").on(t.status, t.availableAt),
    index("outbox_events_created_idx").on(t.createdAt),
    uniqueIndex("outbox_events_pending_dedupe_unique")
      .on(t.dedupeKey)
      .where(sql`${t.status} = 'pending' and ${t.dedupeKey} is not null`),
  ],
);

/** B93 short-lived distributed coordinator lease for outbox dispatch. */
export const outboxDispatchLeases = pgTable("outbox_dispatch_leases", {
  leaseName: text("lease_name").primaryKey(),
  holder: text("holder").notNull(),
  acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** Per-destination delivery tracking for partial-success and idempotent retry. */
export const outboxDeliveries = pgTable(
  "outbox_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    outboxId: uuid("outbox_id")
      .notNull()
      .references(() => outboxEvents.id, { onDelete: "cascade" }),
    /** publisherName + channel */
    target: text("target").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    /** Destination-level claim token (the claiming worker's lease token). */
    claimedBy: uuid("claimed_by"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    idempotencyKey: text("idempotency_key"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("outbox_deliveries_outbox_target_unique").on(t.outboxId, t.target),
    index("outbox_deliveries_outbox_status_idx").on(t.outboxId, t.status),
    index("outbox_deliveries_claim_idx").on(t.outboxId, t.status, t.claimedUntil),
    check(
      "outbox_deliveries_status_check",
      sql`${t.status} in ('pending','delivered','failed')`,
    ),
  ],
);

/** Live realtime session leases: the routing authority for per-user hints. */
export const realtimeSessions = pgTable(
  "realtime_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    providerNodeId: uuid("provider_node_id").references(() => providerNodes.id, {
      onDelete: "set null",
    }),
    providerKind: text("provider_kind").notNull(),
    connectionId: text("connection_id").notNull(),
    /** Server-generated allocation id that this lease is bound to. */
    allocationId: text("allocation_id"),
    channels: jsonb("channels")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** active | closed | revoked | expired */
    state: text("state").notNull().default("active"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    attachCount: integer("attach_count").notNull().default(0),
    lastRenewedAt: timestamp("last_renewed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("realtime_sessions_connection_unique").on(t.connectionId),
    uniqueIndex("realtime_sessions_allocation_unique")
      .on(t.allocationId)
      .where(sql`${t.allocationId} is not null`),
    index("realtime_sessions_user_state_idx").on(t.userId, t.state),
    index("realtime_sessions_provider_state_idx").on(t.providerNodeId, t.state),
    index("realtime_sessions_expiry_idx").on(t.expiresAt),
    check(
      "realtime_sessions_state_check",
      sql`${t.state} in ('active','closed','revoked','expired')`,
    ),
  ],
);

/** Signed routing snapshots served by the multi-cloud control plane. */
export const routingSnapshots = pgTable(
  "routing_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    version: bigint("version", { mode: "number" }).notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    signature: text("signature"),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("routing_snapshots_version_unique").on(t.version)],
);

/** Single-writer leader lease for control-plane coordination. */
export const controlPlaneLeases = pgTable("control_plane_leases", {
  leaseKey: text("lease_key").primaryKey(),
  holderId: text("holder_id").notNull(),
  epoch: bigint("epoch", { mode: "number" }).notNull().default(1),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Durable deletion manifest. Object keys are never forgotten just because an
 * R2 delete failed or a row was hard-deleted: the job stays pending and is
 * retried until storage confirms it is gone.
 */
export const deletionJobs = pgTable(
  "deletion_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subjectType: text("subject_type").notNull().default("object"),
    subjectId: text("subject_id"),
    objectKey: text("object_key").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    index("deletion_jobs_status_available_idx").on(t.status, t.availableAt),
    uniqueIndex("deletion_jobs_pending_key_unique")
      .on(t.objectKey)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/**
 * Attachment upload intents: a scoped, single-use key bound to its uploader,
 * expected type and size. Bytes go browser -> R2 directly; the server verifies
 * the stored object before any message may reference the key.
 */
export const attachmentIntents = pgTable(
  "attachment_intents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull(),
    kind: text("kind").notNull(),
    expectedMime: text("expected_mime").notNull(),
    expectedSize: integer("expected_size").notNull(),
    status: text("status").notNull().default("pending"),
    messageId: uuid("message_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("attachment_intents_key_unique").on(t.objectKey),
    index("attachment_intents_user_idx").on(t.userId, t.createdAt),
    index("attachment_intents_status_expiry_idx").on(t.status, t.expiresAt),
  ],
);

/**
 * "Delete for me": the bubble disappears from one side only. Deleting for
 * everyone writes `messages.deletedAt` instead, which both sides see.
 */
export const messageHides = pgTable(
  "message_hides",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId] })],
);

// --- Anonymous chat ---------------------------------------------------------
//
// Two students who have never matched can talk without names or photos. The
// pairing is a queue: whoever is waiting longest gets the next person. Nothing
// here is shown to either side except a per-thread mask and a topic.

export const anonQueue = pgTable("anon_queue", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Ice-breaker the waiting student picked; carried into the thread. */
  topic: text("topic").notNull().default("anything"),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
});

export const anonThreads = pgTable(
  "anon_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Always the lexicographically smaller user id. */
    userA: text("user_a")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    userB: text("user_b")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    topic: text("topic").notNull().default("anything"),
    /** active | ended */
    status: text("status").notNull().default("active"),
    endedBy: text("ended_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    check("anon_threads_ordered_pair_check", sql`${t.userA} < ${t.userB}`),
    check("anon_threads_no_self_check", sql`${t.userA} <> ${t.userB}`),
    index("anon_threads_user_a_idx").on(t.userA, t.createdAt),
    index("anon_threads_user_b_idx").on(t.userB, t.createdAt),
    // One active anonymous pairing per person, enforced by the database.
    uniqueIndex("anon_threads_one_active_a")
      .on(t.userA)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex("anon_threads_one_active_b")
      .on(t.userB)
      .where(sql`${t.status} = 'active'`),
  ],
);

export const anonMessages = pgTable(
  "anon_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => anonThreads.id, { onDelete: "cascade" }),
    sender: text("sender")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: varchar("body", { length: 1000 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [index("anon_messages_thread_created_idx").on(t.threadId, t.createdAt)],
);

/** Per-user, per-conversation notification mute. */
export const mutes = pgTable(
  "mutes",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.matchId, t.userId] })],
);

export const blocks = pgTable(
  "blocks",
  {
    blocker: text("blocker")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    blocked: text("blocked")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.blocker, t.blocked] }),
    check("blocks_no_self_check", sql`${t.blocker} <> ${t.blocked}`),
    index("blocks_blocked_idx").on(t.blocked),
  ],
);

/** A pass keeps a card from resurfacing. Same pair rules as likes. */
export const passes = pgTable(
  "passes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromUser: text("from_user")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toUser: text("to_user")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("passes_from_to_unique").on(t.fromUser, t.toUser),
    check("passes_no_self_check", sql`${t.fromUser} <> ${t.toUser}`),
    index("passes_from_user_idx").on(t.fromUser),
  ],
);

/**
 * 24h idempotency for like / pass / message / report. A double-tap on a flaky
 * campus connection must never create two rows or two messages.
 */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    scope: text("scope").notNull(),
    /** Conversation or resource the key applies to; part of the payload check. */
    scopeId: text("scope_id"),
    /** Hash of the canonical request payload; a mismatch is a CONFLICT. */
    payloadHash: text("payload_hash"),
    /** pending while the mutation runs, done when the canonical result exists. */
    status: text("status").notNull().default("done"),
    response: jsonb("response").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.key] }),
    index("idempotency_keys_created_idx").on(t.createdAt),
  ],
);

export const reports = pgTable(
  "reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reporter: text("reporter")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    subject: text("subject")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    details: text("details"),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("reports_status_created_idx").on(t.status, t.createdAt),
    index("reports_subject_idx").on(t.subject),
  ],
);

/**
 * Campus events: hackathons looking for teammates, fests, workshops, meetups.
 * A student posts one, everyone else can join, and the host sees who is in.
 */
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hostId: text("host_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: varchar("title", { length: 120 }).notNull(),
    description: text("description").notNull(),
    /** hackathon | meetup | workshop | sports | culture | party | study */
    kind: text("kind").notNull().default("meetup"),
    /** offline | online */
    mode: text("mode").notNull().default("offline"),
    venue: text("venue"),
    city: text("city"),
    link: text("link"),
    collegeId: integer("college_id").references(() => colleges.id, {
      onDelete: "set null",
    }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    capacity: smallint("capacity"),
    /** Wide poster image: bucket key, served through /api/media. */
    bannerKey: text("banner_key"),
    /** campus | metro — how far the post should travel. */
    audience: text("audience").notNull().default("metro"),
    /** team | members | anyone — what the host is actually looking for. */
    lookingFor: text("looking_for").notNull().default("anyone"),
    tags: jsonb("tags")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    isDemo: boolean("is_demo").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("events_starts_at_idx").on(t.startsAt),
    index("events_kind_starts_idx").on(t.kind, t.startsAt),
    index("events_host_idx").on(t.hostId),
  ],
);

export const eventMembers = pgTable(
  "event_members",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** host | going */
    role: text("role").notNull().default("going"),
    note: varchar("note", { length: 200 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.userId] }),
    index("event_members_user_idx").on(t.userId),
  ],
);

// --- Samachar ---------------------------------------------------------------
//
// The anonymous campus newspaper. A post is public, but authorship is never
// rendered: the wall only carries a section tag, an optional branch flair and
// the text itself. `user_id` exists for moderation and is selected ONLY by the
// owner audit route.

export const samacharPosts = pgTable(
  "samachar_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    collegeId: integer("college_id"),
    branchFlair: text("branch_flair"),
    section: text("section").notNull(),
    heading: varchar("heading", { length: 50 }).notNull(),
    body: varchar("body", { length: 600 }).notNull(),
    upvotes: integer("upvotes").notNull().default(0),
    hidden: boolean("hidden").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "samachar_posts_section_check",
      sql`${t.section} in ('gossip','notice','appreciation','rant','question')`,
    ),
    index("samachar_posts_created_idx").on(sql`${t.createdAt} desc`),
    index("samachar_posts_upvotes_idx").on(sql`${t.upvotes} desc`),
    index("samachar_posts_hidden_created_idx").on(t.hidden, sql`${t.createdAt} desc`),
  ],
);

/** One upvote per student per post; the counter on `samachar_posts` is the read. */
export const samacharUpvotes = pgTable(
  "samachar_upvotes",
  {
    postId: uuid("post_id")
      .notNull()
      .references(() => samacharPosts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.userId] })],
);

/**
 * Anonymous replies. No author column is ever selected outside moderation; the
 * counter on the wall is a grouped read, and the bodies load only when a post
 * is opened so the wall never pays for comments nobody read.
 */
export const samacharComments = pgTable(
  "samachar_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => samacharPosts.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    body: varchar("body", { length: 280 }).notNull(),
    hidden: boolean("hidden").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("samachar_comments_post_idx").on(t.postId, t.createdAt)],
);

export const samacharReactions = pgTable(
  "samachar_reactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => samacharPosts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("samachar_reactions_post_user_unique").on(t.postId, t.userId),
    check(
      "samachar_reactions_emoji_check",
      sql`${t.emoji} in ('😂','💀','👀','🥲','❤️')`,
    ),
    index("samachar_reactions_post_idx").on(t.postId),
  ],
);

export const samacharReports = pgTable(
  "samachar_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => samacharPosts.id, { onDelete: "cascade" }),
    reporterId: text("reporter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("samachar_reports_post_reporter_unique").on(t.postId, t.reporterId),
    check(
      "samachar_reports_reason_check",
      sql`${t.reason} in ('abusive','harassment','defamatory','spam')`,
    ),
    index("samachar_reports_post_idx").on(t.postId),
  ],
);

/**
 * Sign-in security log.
 *
 * This answers "who signed in, from roughly where, and when" for account
 * safety and for a lawful law-enforcement request. It is NOT live tracking: we
 * write one row per successful session, the browser may complete it once with
 * the GPS fix taken at that moment, and we keep the newest three per person.
 * The raw IP is never stored — only a keyed hash, so the row can be matched
 * against an IP a lawful request gives us without becoming an IP database.
 */
export const loginEvents = pgTable(
  "login_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** sha256(ip + BETTER_AUTH_SECRET). Never the raw address. */
    ipHash: text("ip_hash").notNull(),
    /** Precise browser GPS at sign-in, nullable; never streamed or updated later. */
    geoLat: real("geo_lat"),
    geoLng: real("geo_lng"),
    geoAccuracyM: real("geo_accuracy_m"),
    approxCity: text("approx_city"),
    approxCountry: text("approx_country"),
    userAgent: text("user_agent"),
    /** Better Auth session this event belongs to; the beacon correlates on it. */
    sessionId: text("session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("login_events_user_created_idx").on(t.userId, sql`${t.createdAt} desc`),
    index("login_events_created_idx").on(sql`${t.createdAt} desc`),
  ],
);

/** Every owner visit to the safety log leaves a row. Its own table: this data
 * is more sensitive than Samachar moderation, so the access trail is separate. */
export const safetyAuditLog = pgTable(
  "safety_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("safety_audit_log_created_idx").on(sql`${t.createdAt} desc`)],
);

/**
 * Objects whose old version could not be deleted after a successful replace.
 * Written only when the storage delete fails; the admin console lists them so
 * the owner can retry instead of paying for invisible bytes forever.
 */
export const mediaOrphans = pgTable(
  "media_orphans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    objectKey: text("object_key").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("media_orphans_key_unique").on(t.objectKey),
    index("media_orphans_created_idx").on(sql`${t.createdAt} desc`),
  ],
);

/**
 * Admin console trail. Append-only: every view and every moderation action
 * writes one row, with the acting admin and a keyed hash of the request IP.
 * The retention job never purges this table.
 */
export const adminAuditLog = pgTable(
  "admin_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    adminEmail: text("admin_email").notNull(),
    action: text("action").notNull(),
    targetUserId: text("target_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    details: jsonb("details")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** sha256(ip + BETTER_AUTH_SECRET); the raw address is never stored. */
    ipHash: text("ip_hash"),
  },
  (t) => [
    index("admin_audit_log_created_idx").on(sql`${t.createdAt} desc`),
    index("admin_audit_log_target_idx").on(t.targetUserId),
  ],
);

/** Every visit to the owner audit surface leaves a row. */
export const samacharAuditLog = pgTable(
  "samachar_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    postId: uuid("post_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("samachar_audit_log_created_idx").on(sql`${t.createdAt} desc`)],
);

/**
 * A voice or video call between two matched people.
 *
 * The row is the signalling channel: the caller writes `ringing`, the callee
 * answers (`active`) or declines, and either side ends it. Media never touches
 * this table — LiveKit carries it. `providerId` + `providerUrl` are stored so a
 * call can be re-issued on the other LiveKit project when the one carrying it
 * stops answering (see lib/calls/providers.ts).
 */
export const calls = pgTable(
  "calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    callerId: text("caller_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    calleeId: text("callee_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** voice | video */
    kind: text("kind").notNull().default("voice"),
    /** ringing | active | declined | ended | missed */
    status: text("status").notNull().default("ringing"),
    /** Which LiveKit project carries this call, and where it connects. */
    providerId: text("provider_id").notNull(),
    providerUrl: text("provider_url").notNull(),
    room: text("room").notNull(),
    /** Set when the provider has to be swapped mid-call. */
    switchedAt: timestamp("switched_at", { withTimezone: true }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("calls_kind_check", sql`${t.kind} in ('voice','video')`),
    check(
      "calls_status_check",
      sql`${t.status} in ('ringing','active','declined','ended','missed')`,
    ),
    index("calls_match_created_idx").on(t.matchId, sql`${t.createdAt} desc`),
    index("calls_callee_status_idx").on(t.calleeId, t.status, sql`${t.createdAt} desc`),
    /**
     * One open call per match, enforced by the database rather than by the
     * read-then-insert in startCall: two phones double-tapping "call" at the
     * same moment would otherwise create two rings. Partial, so history
     * (declined/ended/missed) is unconstrained.
     */
    uniqueIndex("calls_one_open_per_match")
      .on(t.matchId)
      .where(sql`${t.status} in ('ringing','active')`),
  ],
);

// --- ChatMesh provider registry and quota ledger ------------------------------
//
// Registry rows describe infrastructure resources by immutable UUID. They hold
// secret *references* only; secrets stay in the server environment. Quota
// samples and reservations are separate append/lease rows so admission can be
// computed without contacting a provider on every request.

export const providerNodes = pgTable(
  "provider_nodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** neon | supabase | ably | cloudflare-worker | cloudflare-do | r2 | livekit |
     *  vercel | laptop-pg | laptop-gateway */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    /** e.g. core-pg, chat-store, realtime, gateway, controller, backup, media */
    roles: jsonb("roles")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    priority: integer("priority").notNull().default(100),
    /** new | verifying | healthy | warning | draining | read_only | quarantined | retired */
    state: text("state").notNull().default("new"),
    ownerApproved: boolean("owner_approved").notNull().default(false),
    /** Environment variable name or secret-store reference; never a secret. */
    secretRef: text("secret_ref"),
    quotaScope: text("quota_scope").notNull(),
    endpoint: text("endpoint"),
    region: text("region"),
    schemaVersion: integer("schema_version").notNull().default(1),
    config: jsonb("config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: integer("version").notNull().default(1),
    lastHealthyAt: timestamp("last_healthy_at", { withTimezone: true }),
    /** Verification evidence: set only after capability/quota/connectivity checks. */
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: text("verified_by"),
    replacesNodeId: uuid("replaces_node_id"),
    quarantineReason: text("quarantine_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("provider_nodes_kind_name_unique").on(t.kind, t.name),
    index("provider_nodes_state_idx").on(t.state),
    check(
      "provider_nodes_state_check",
      sql`${t.state} in ('new','verifying','healthy','warning','draining','read_only','quarantined','retired')`,
    ),
  ],
);

export const providerQuotaSamples = pgTable(
  "provider_quota_samples",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => providerNodes.id, { onDelete: "cascade" }),
    dimension: text("dimension").notNull(),
    limitValue: doublePrecision("limit_value").notNull(),
    /** NULL is allowed: unknown usage must never be represented as zero. */
    usedValue: doublePrecision("used_value"),
    reservedValue: doublePrecision("reserved_value").notNull().default(0),
    /** dashboard | meter | estimate */
    source: text("source").notNull().default("estimate"),
    /** True when the provider API could not report this metric. */
    unknown: boolean("unknown").notNull().default(false),
    confidence: doublePrecision("confidence"),
    /** cumulative | peak | current | estimated */
    metricKind: text("metric_kind").notNull().default("cumulative"),
    notes: text("notes"),
    measuredAt: timestamp("measured_at", { withTimezone: true }).notNull().defaultNow(),
    resetsAt: timestamp("resets_at", { withTimezone: true }),
  },
  (t) => [
    index("provider_quota_samples_node_dimension_idx").on(
      t.nodeId,
      t.dimension,
      t.measuredAt,
    ),
  ],
);

/**
 * Durable monthly usage counters. Provider usage APIs are unavailable on some
 * free plans, and disposable outbox hints expire after seven days. These rows
 * accumulate what ChatMesh actually observed (publishes, deliveries, retries,
 * connection allocations, provider rejections) for the current UTC month so
 * admission never derives a month from short-lived records.
 */
export const providerUsageCounters = pgTable(
  "provider_usage_counters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => providerNodes.id, { onDelete: "cascade" }),
    dimension: text("dimension").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    value: doublePrecision("value").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("provider_usage_counters_node_dimension_period_unique").on(
      t.nodeId,
      t.dimension,
      t.periodStart,
    ),
  ],
);

/** Durable distinct users per provider node and UTC month (for MAU quotas). */
export const providerUsageMonthlyUsers = pgTable(
  "provider_usage_monthly_users",
  {
    nodeId: uuid("node_id")
      .notNull()
      .references(() => providerNodes.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    userId: text("user_id").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.periodStart, t.userId] })],
);

export const budgetReservations = pgTable(
  "budget_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => providerNodes.id, { onDelete: "cascade" }),
    dimension: text("dimension").notNull(),
    amount: doublePrecision("amount").notNull(),
    workload: text("workload").notNull(),
    /** Correlation id (e.g. realtime allocation id) for release on end. */
    ref: text("ref"),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("budget_reservations_node_expiry_idx").on(t.nodeId, t.expiresAt),
    index("budget_reservations_active_idx").on(t.nodeId, t.dimension, t.expiresAt),
    index("budget_reservations_ref_idx").on(t.ref),
  ],
);

/**
 * Distributed token buckets shared by every app instance. Atomic upsert keeps
 * rate limits correct behind serverless fan-out instead of per-process memory.
 */
export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    scope: text("scope").notNull(),
    subject: text("subject").notNull(),
    tokens: doublePrecision("tokens").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.subject] }),
    index("rate_limit_buckets_updated_idx").on(t.updatedAt),
  ],
);

/**
 * Backup audit trail: one row per logical checkpoint, daily encrypted dump or
 * restore drill. The encrypted artifact lives in R2 (or a local backup dir).
 */
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** checkpoint | daily | restore_test */
    kind: text("kind").notNull(),
    /** running | ok | failed */
    status: text("status").notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    objectKey: text("object_key"),
    manifest: jsonb("manifest")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    verification: jsonb("verification")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** True only when this artifact can actually restore data (not a manifest). */
    recoverable: boolean("recoverable").notNull().default(false),
    error: text("error"),
  },
  (t) => [index("backup_runs_kind_started_idx").on(t.kind, sql`${t.startedAt} desc`)],
);

/**
 * Sanitized operational telemetry pushed by a node agent (the NOVA laptop
 * agent is the first producer). No secrets, file paths or private endpoints
 * belong in `payload`; the ingest route validates a bounded schema.
 */
export const nodeTelemetry = pgTable(
  "node_telemetry",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => providerNodes.id, { onDelete: "cascade" }),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull().defaultNow(),
    /** Raw observed recommendation for this sample: healthy | warning | draining. */
    state: text("state").notNull().default("healthy"),
    /** Monotonic per-node sample sequence used to reject replays. */
    sequence: bigint("sequence", { mode: "number" }),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [
    index("node_telemetry_node_captured_idx").on(t.nodeId, sql`${t.capturedAt} desc`),
    index("node_telemetry_captured_idx").on(sql`${t.capturedAt} desc`),
  ],
);

/**
 * Dynamic database placement record. One row per data partition (the default
 * partition is the whole single-tenant database). Only the operator changes
 * the active writer; this table records the route epoch, canonical location,
 * fencing time and migration state so a stale replica can never be promoted
 * implicitly. No per-request DATABASE_URL switching is permitted.
 */
export const databasePlacements = pgTable(
  "database_placements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partitionKey: text("partition_key").notNull().default("default"),
    canonicalNodeId: uuid("canonical_node_id").references(() => providerNodes.id, {
      onDelete: "set null",
    }),
    writerNodeId: uuid("writer_node_id").references(() => providerNodes.id, {
      onDelete: "set null",
    }),
    migrationTargetNodeId: uuid("migration_target_node_id").references(
      () => providerNodes.id,
      { onDelete: "set null" },
    ),
    routeEpoch: integer("route_epoch").notNull().default(1),
    /** Fencing token: a writer must present the active epoch to write. */
    ownershipEpoch: bigint("ownership_epoch", { mode: "number" }).notNull().default(1),
    fencingToken: text("fencing_token"),
    /** Bounded control-plane authority lease for the current writer. */
    authorityValidUntil: timestamp("authority_valid_until", { withTimezone: true }),
    authorityHolder: text("authority_holder"),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    failoverEligible: boolean("failover_eligible").notNull().default(false),
    /** unknown | pending | streaming | caught_up | verified | failed */
    replicationState: text("replication_state").notNull().default("unknown"),
    /** steady | planning | copying | syncing | verifying | fencing | cutover | rollback */
    migrationState: text("migration_state").notNull().default("steady"),
    /** Filled once verification passes; a migration cannot cut over without it. */
    lastCheckpointAt: timestamp("last_checkpoint_at", { withTimezone: true }),
    fencedAt: timestamp("fenced_at", { withTimezone: true }),
    notes: text("notes"),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("database_placements_partition_unique").on(t.partitionKey),
    index("database_placements_writer_idx").on(t.writerNodeId),
    check(
      "database_placements_replication_check",
      sql`${t.replicationState} in ('unknown','pending','streaming','caught_up','verified','failed')`,
    ),
    check(
      "database_placements_migration_check",
      sql`${t.migrationState} in ('steady','planning','copying','syncing','verifying','fencing','cutover','rollback')`,
    ),
  ],
);

/** Durable ownership-transfer state for DatabaseMesh. */
export const partitionTransfers = pgTable(
  "partition_transfers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partitionKey: text("partition_key").notNull(),
    fromNodeId: text("from_node_id").notNull(),
    toNodeId: text("to_node_id").notNull(),
    fromEpoch: bigint("from_epoch", { mode: "number" }).notNull(),
    toEpoch: bigint("to_epoch", { mode: "number" }).notNull(),
    state: text("state").notNull().default("preparing"),
    failedStep: text("failed_step"),
    details: jsonb("details")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    cutoverAt: timestamp("cutover_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    index("partition_transfers_partition_idx").on(
      t.partitionKey,
      sql`${t.startedAt} desc`,
    ),
  ],
);

/** Derived cross-partition inbox projection (not authoritative). */
export const inboxProjections = pgTable(
  "inbox_projections",
  {
    userId: text("user_id").notNull(),
    matchId: uuid("match_id").notNull(),
    partitionKey: text("partition_key").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull(),
    rebuiltAt: timestamp("rebuilt_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.matchId] }),
    index("inbox_projections_user_activity_idx").on(
      t.userId,
      sql`${t.lastActivityAt} desc`,
    ),
  ],
);

/** Signed, epoch-fenced control-plane operation log. */
export const controlPlaneOperations = pgTable(
  "control_plane_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idempotencyKey: text("idempotency_key").notNull(),
    controllerId: text("controller_id").notNull(),
    epoch: bigint("epoch", { mode: "number" }).notNull(),
    opType: text("op_type").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("applied"),
    result: jsonb("result")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("control_plane_operations_key_unique").on(t.idempotencyKey)],
);

/** Feature-tagged DB activity samples for compute wake-up accounting. */
export const dbActivitySamples = pgTable(
  "db_activity_samples",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    instanceId: text("instance_id").notNull(),
    feature: text("feature").notNull(),
    queries: integer("queries").notNull().default(1),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [index("db_activity_samples_time_idx").on(sql`${t.capturedAt} desc`)],
);

/** Incremental recovery log written by triggers inside routed writer transactions. */
export const replicationChanges = pgTable(
  "replication_changes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    partitionKey: text("partition_key").notNull(),
    epoch: bigint("epoch", { mode: "number" }).notNull(),
    tableName: text("table_name").notNull(),
    op: text("op").notNull(),
    rowKey: text("row_key").notNull(),
    rowData: jsonb("row_data").$type<Record<string, unknown> | null>(),
    oldData: jsonb("old_data").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("replication_changes_partition_epoch_idx").on(t.partitionKey, t.epoch, t.id),
  ],
);

/** Durable standby replication cursor per partition and target node. */
export const partitionReplicationState = pgTable(
  "partition_replication_state",
  {
    partitionKey: text("partition_key").notNull(),
    targetNodeId: uuid("target_node_id").notNull(),
    writerNodeId: uuid("writer_node_id").notNull(),
    writerEpoch: bigint("writer_epoch", { mode: "number" }).notNull(),
    lastChangeId: bigint("last_change_id", { mode: "number" }).notNull().default(0),
    lastChangeXid: bigint("last_change_xid", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.partitionKey, t.targetNodeId] })],
);

/** B91 explicit per-partition recovery policy (one designated target by default). */
export const partitionRecoveryPolicies = pgTable("partition_recovery_policies", {
  partitionKey: text("partition_key").primaryKey(),
  primaryTargetNodeId: uuid("primary_target_node_id").references(() => providerNodes.id, {
    onDelete: "set null",
  }),
  recoveryMode: text("recovery_mode").notNull().default("standby"),
  recoveryTargetCount: integer("recovery_target_count").notNull().default(1),
  novaAssisted: boolean("nova_assisted").notNull().default(false),
  offsiteBackup: boolean("offsite_backup").notNull().default(true),
  notes: text("notes"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** B74/B88 per-target replication policy. Defaults apply only to chat-store nodes. */
export const replicationTargetPolicies = pgTable("replication_target_policies", {
  nodeId: uuid("node_id").primaryKey(),
  enabled: boolean("enabled").notNull().default(true),
  required: boolean("required").notNull().default(true),
  mode: text("mode").notNull().default("standby"),
  maxLagMs: integer("max_lag_ms").notNull().default(300000),
  priority: integer("priority").notNull().default(100),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** B74 quota-aware replication backoff and bounded retries per target. */
export const replicationSchedule = pgTable(
  "replication_schedule",
  {
    partitionKey: text("partition_key").notNull(),
    targetNodeId: uuid("target_node_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    state: text("state").notNull().default("idle"),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.partitionKey, t.targetNodeId] })],
);

/** B86 durable reconciliation jobs for global security and erasure state. */
export const partitionReconciliationJobs = pgTable("partition_reconciliation_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  userId: text("user_id"),
  partnerId: text("partner_id"),
  subjectId: text("subject_id"),
  partitionKey: text("partition_key"),
  targetNodeId: uuid("target_node_id"),
  payload: jsonb("payload")
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

/** B86 durable erasure request; complete only after all required scopes confirm. */
export const accountErasureRequests = pgTable("account_erasure_requests", {
  userId: text("user_id").primaryKey(),
  status: text("status").notNull().default("pending"),
  scope: jsonb("scope")
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  attempts: integer("attempts").notNull().default(0),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** P1 indexed message -> partition routing record. */
export const messageRoutes = pgTable("message_routes", {
  messageId: uuid("message_id").primaryKey(),
  matchId: uuid("match_id").notNull(),
  partitionKey: text("partition_key").notNull(),
  writerNodeId: uuid("writer_node_id"),
  ownershipEpoch: bigint("ownership_epoch", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type User = typeof users.$inferSelect;
export type Event = typeof events.$inferSelect;
export type EventMember = typeof eventMembers.$inferSelect;
export type College = typeof colleges.$inferSelect;
export type Profile = typeof profiles.$inferSelect;
export type Like = typeof likes.$inferSelect;
export type Pass = typeof passes.$inferSelect;
export type Match = typeof matches.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type AnonThread = typeof anonThreads.$inferSelect;
export type AnonMessage = typeof anonMessages.$inferSelect;
export type Photo = typeof photos.$inferSelect;
export type SamacharPost = typeof samacharPosts.$inferSelect;
export type Call = typeof calls.$inferSelect;
export type AdminAuditEntry = typeof adminAuditLog.$inferSelect;

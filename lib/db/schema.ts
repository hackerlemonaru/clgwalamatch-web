import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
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
  },
  (t) => [index("messages_match_created_idx").on(t.matchId, t.createdAt)],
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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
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

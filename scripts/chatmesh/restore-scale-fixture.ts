/**
 * Realistic-scale synthetic dataset for the NOVA-independent restore drill.
 * Loopback PostgreSQL only. Recreates a fresh database, applies all migrations
 * and inserts deterministic rows covering users/auth, messages/order,
 * receipts/inbox, provider registry, placements, writer authority,
 * replication checkpoints, revocations, deletion jobs and media authorization.
 *
 * Usage:
 *   SCALE_DB=cwm_final_scale_src pnpm exec tsx scripts/chatmesh/restore-scale-fixture.ts
 */
import postgres from "postgres";
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh/adapters";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

const baseUrl = process.env.SCALE_BASE_URL ?? "postgres://cwm@127.0.0.1:56432";
const dbName = (process.env.SCALE_DB ?? "cwm_final_scale_src").replace(
  /[^a-zA-Z0-9_]/g,
  "",
);
const base = new URL(baseUrl);
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(base.hostname)) {
  throw new Error("restore-scale-fixture refuses a non-loopback database");
}
const adminUrl = new URL(base.toString());
adminUrl.pathname = "/postgres";
const targetUrl = new URL(base.toString());
targetUrl.pathname = `/${dbName}`;

async function main() {
  const startedAt = Date.now();
  await assertDatabaseTarget({
    url: adminUrl.toString(),
    operation: "restore-scale-fixture",
  });
  await assertDatabaseTarget({
    url: targetUrl.toString(),
    operation: "restore-scale-fixture",
    connect: false,
  });
  const admin = postgres(adminUrl.toString(), { max: 1 });
  await admin.unsafe(`drop database if exists "${dbName}" with (force)`);
  await admin.unsafe(`create database "${dbName}"`);
  await admin.end();
  const migrations = await applyMigrationsToUrl(targetUrl.toString());
  const sql = postgres(targetUrl.toString(), { max: 1 });
  const seeded = await sql.begin(async (tx) => {
    // 1,000 users: 50 soft-deleted, 20 suspended, 930 active.
    await tx.unsafe(`
      insert into users (id, name, email, email_verified, dob, age_verified_at, gender, consent_at, account_status, deleted_at, created_at)
      select
        'scale-u-' || lpad(i::text, 4, '0'),
        'Scale User ' || i,
        'scale' || i || '@scale.invalid',
        true,
        date '2003-01-01',
        timestamp with time zone '2026-10-01 00:00:00+00',
        case when i % 2 = 0 then 'woman' else 'man' end,
        timestamp with time zone '2026-10-01 00:00:00+00',
        case when i > 980 then 'banned' else 'active' end,
        case when i > 950 then timestamp with time zone '2026-11-20 00:00:00+00' else null end,
        timestamp with time zone '2026-10-01 00:00:00+00' + (i || ' minutes')::interval
      from generate_series(1, 1000) i
    `);
    // 900 active auth sessions and 1,000 auth account rows (900 credential, 100 Google).
    await tx.unsafe(`
      insert into sessions (id, expires_at, token, ip_address, user_agent, user_id, created_at, updated_at)
      select
        'scale-sess-' || lpad(i::text, 4, '0'),
        timestamp with time zone '2027-03-01 00:00:00+00',
        'scale-token-' || md5('scale-token-' || i),
        '127.0.0.1',
        'ScaleDrill/1.0',
        'scale-u-' || lpad(i::text, 4, '0'),
        timestamp with time zone '2026-12-01 00:00:00+00' + (i || ' minutes')::interval,
        timestamp with time zone '2026-12-01 00:00:00+00' + (i || ' minutes')::interval
      from generate_series(1, 900) i
    `);
    await tx.unsafe(`
      insert into accounts (id, account_id, provider_id, user_id, password, created_at, updated_at)
      select
        'scale-acct-' || lpad(i::text, 4, '0'),
        'scale-u-' || lpad(i::text, 4, '0'),
        'credential',
        'scale-u-' || lpad(i::text, 4, '0'),
        '$argon2id$v=19$m=65536,t=3,p=4$c2NhbGVzYWx0c2NhbGVzYWx0$' || md5('scale-password-' || i),
        timestamp with time zone '2026-10-01 00:00:00+00',
        timestamp with time zone '2026-10-01 00:00:00+00'
      from generate_series(1, 900) i
    `);
    await tx.unsafe(`
      insert into accounts (id, account_id, provider_id, user_id, access_token, created_at, updated_at)
      select
        'scale-acct-' || lpad(i::text, 4, '0'),
        'google-' || i,
        'google',
        'scale-u-' || lpad(i::text, 4, '0'),
        'scale-google-token-' || md5('scale-google-' || i),
        timestamp with time zone '2026-10-01 00:00:00+00',
        timestamp with time zone '2026-10-01 00:00:00+00'
      from generate_series(901, 1000) i
    `);
    // 250 conversations, 100 messages each = 25,000 messages.
    await tx.unsafe(`
      insert into matches (id, user_a, user_b, source, created_at)
      select
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        'scale-u-' || lpad((m * 2 - 1)::text, 4, '0'),
        'scale-u-' || lpad((m * 2)::text, 4, '0'),
        'pair',
        timestamp with time zone '2026-11-01 00:00:00+00' + (m || ' hours')::interval
      from generate_series(1, 250) m
    `);
    await tx.unsafe(`
      insert into conversation_streams (conversation_id, last_sequence, min_replay_sequence, updated_at)
      select
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        111,
        1,
        timestamp with time zone '2026-12-20 00:00:00+00'
      from generate_series(1, 250) m
    `);
    await tx.unsafe(`
      insert into messages (
        id, match_id, sender, body, created_at, read_at, kind, media_key, media_mime,
        duration_ms, edited_at, deleted_at, client_id, sequence, revision
      )
      select
        md5('scale-msg-' || m || '-' || s)::uuid,
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        case when s % 2 = 0 then 'scale-u-' || lpad((m * 2)::text, 4, '0') else 'scale-u-' || lpad((m * 2 - 1)::text, 4, '0') end,
        repeat('scale message body ', 3) || 'm' || m || ' s' || s,
        timestamp with time zone '2026-11-02 00:00:00+00' + ((m * 100 + s) || ' minutes')::interval,
        case when s <= 90 then timestamp with time zone '2026-11-03 00:00:00+00' else null end,
        case when s % 25 = 0 then 'image' else 'text' end,
        case when s % 25 = 0 then 'scale/' || m || '/' || s || '.jpg' else null end,
        case when s % 25 = 0 then 'image/jpeg' else null end,
        case when s % 25 = 0 then 2048 else null end,
        case when s % 20 = 0 then timestamp with time zone '2026-11-04 00:00:00+00' else null end,
        case when s % 50 = 0 then timestamp with time zone '2026-11-05 00:00:00+00' else null end,
        'scale-client-' || m || '-' || s,
        s,
        case when s % 20 = 0 then 2 else 1 end
      from generate_series(1, 250) m
      cross join generate_series(1, 100) s
    `);
    // 100 message.created events + 11 edit/delete/receipt/hidden events per conversation.
    await tx.unsafe(`
      insert into message_events (event_id, conversation_id, sequence, type, entity_id, actor_id, revision, payload, created_at)
      select
        md5('scale-evt-' || m || '-' || s)::uuid,
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        s,
        'message.created',
        md5('scale-msg-' || m || '-' || s)::uuid,
        case when s % 2 = 0 then 'scale-u-' || lpad((m * 2)::text, 4, '0') else 'scale-u-' || lpad((m * 2 - 1)::text, 4, '0') end,
        1,
        jsonb_build_object('sequence', s),
        timestamp with time zone '2026-11-02 00:00:00+00' + ((m * 100 + s) || ' minutes')::interval
      from generate_series(1, 250) m
      cross join generate_series(1, 100) s
    `);
    await tx.unsafe(`
      insert into message_events (event_id, conversation_id, sequence, type, entity_id, actor_id, revision, payload, created_at)
      select
        md5('scale-evt-extra-' || m || '-' || s)::uuid,
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        s,
        case
          when s between 101 and 105 then 'message.edited'
          when s between 106 and 107 then 'message.deleted'
          when s = 108 then 'receipt.delivered'
          when s = 109 then 'receipt.read'
          else 'message.hidden'
        end,
        md5('scale-msg-' || m || '-' || (100 - (s - 101)) || '-')::uuid,
        'scale-u-' || lpad((m * 2)::text, 4, '0'),
        case when s between 101 and 105 then 2 else 1 end,
        jsonb_build_object('sequence', s, 'scale', true),
        timestamp with time zone '2026-12-01 00:00:00+00' + ((m * 20 + s) || ' minutes')::interval
      from generate_series(1, 250) m
      cross join generate_series(101, 111) s
    `);
    // Inbox/receipt projections for both participants (500 rows).
    await tx.unsafe(`
      insert into conversation_inbox (
        match_id, user_id, last_activity_at, last_message_at, last_message_id, last_preview,
        last_from_me, last_kind, unread_count, last_read_sequence, last_delivered_sequence, revision, updated_at
      )
      select
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        participant.user_id,
        timestamp with time zone '2026-12-19 00:00:00+00',
        timestamp with time zone '2026-11-02 00:00:00+00' + ((m * 100 + 100) || ' minutes')::interval,
        md5('scale-msg-' || m || '-100')::uuid,
        'scale message body m' || m || ' s100',
        participant.user_id = 'scale-u-' || lpad((m * 2)::text, 4, '0'),
        'text',
        participant.unread,
        participant.read_seq,
        100,
        2,
        timestamp with time zone '2026-12-19 00:00:00+00'
      from generate_series(1, 250) m
      cross join lateral (
        values
          ('scale-u-' || lpad((m * 2 - 1)::text, 4, '0'), 0::integer, 100::bigint),
          ('scale-u-' || lpad((m * 2)::text, 4, '0'), 10::integer, 90::bigint)
      ) as participant(user_id, unread, read_seq)
    `);
    // 2,500 outbox hint rows (10 per conversation).
    await tx.unsafe(`
      insert into outbox_events (conversation_id, topic, payload, status, attempts, available_at, created_at, published_at, dedupe_key, coalesced_count)
      select
        ('00000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid,
        'chat.sync',
        jsonb_build_object('matchId', m, 'hint', k),
        case when k <= 8 then 'published' else 'pending' end,
        case when k <= 8 then 1 else 0 end,
        timestamp with time zone '2026-12-20 00:00:00+00',
        timestamp with time zone '2026-12-19 00:00:00+00' + ((m * 10 + k) || ' minutes')::interval,
        case when k <= 8 then timestamp with time zone '2026-12-19 01:00:00+00' else null end,
        'scale-dedupe-' || m || '-' || k,
        case when k = 10 then 25 else 0 end
      from generate_series(1, 250) m
      cross join generate_series(1, 10) k
    `);
    // Provider registry: 16 nodes (matching the real inventory shape).
    await tx.unsafe(`
      insert into provider_nodes (id, kind, name, roles, capabilities, priority, state, owner_approved, quota_scope, config, schema_version, version, verified_at, verified_by, last_healthy_at)
      select
        md5('scale-node-' || i)::uuid,
        (array['neon','ably','supabase','cloudflare-do','r2','laptop-gateway'])[1 + (i % 6)],
        'scale-provider-' || lpad(i::text, 2, '0'),
        '["chat-store"]'::jsonb,
        '{"scale":true}'::jsonb,
        100 + i,
        case when i <= 12 then 'healthy' when i <= 14 then 'new' else 'quarantined' end,
        i <= 14,
        'per-account',
        jsonb_build_object('projectId', 'scale-project-' || i),
        23,
        1,
        timestamp with time zone '2026-12-20 00:00:00+00',
        'scale-fixture',
        timestamp with time zone '2026-12-20 00:00:00+00'
      from generate_series(1, 16) i
    `);
    // 64 quota samples (4 dimensions x 16 nodes).
    await tx.unsafe(`
      insert into provider_quota_samples (node_id, dimension, limit_value, used_value, reserved_value, source, measured_at, resets_at, unknown, confidence, metric_kind, notes)
      select
        md5('scale-node-' || i)::uuid,
        d.dimension,
        d.limit_value,
        d.used_value,
        0,
        d.source,
        timestamp with time zone '2026-12-22 18:00:00+00',
        case when d.dimension like '%month%' then timestamp with time zone '2027-01-01 00:00:00+00' else null end,
        false,
        0.8,
        case when d.dimension like '%storage%' then 'current' else 'cumulative' end,
        'scale synthetic quota sample'
      from generate_series(1, 16) i
      cross join lateral (
        values
          ('compute_hours_month', 100::double precision, (i * 2.5)::double precision, 'dashboard'),
          ('database_storage_gb', 1::double precision, 0.25::double precision, 'estimate'),
          ('concurrent_connections', 500::double precision, (i * 3)::double precision, 'dashboard'),
          ('messages_month', 6000000::double precision, (i * 100000)::double precision, 'estimate')
      ) as d(dimension, limit_value, used_value, source)
    `);
    // 30 placements, writer fences and replication checkpoints.
    await tx.unsafe(`
      insert into database_placements (
        partition_key, canonical_node_id, writer_node_id, route_epoch, replication_state,
        migration_state, last_checkpoint_at, version, ownership_epoch, fencing_token,
        failover_eligible, authority_valid_until, authority_holder, last_validated_at
      )
      select
        'scale-part-' || lpad(i::text, 2, '0'),
        md5('scale-node-' || (1 + (i % 12)))::uuid,
        md5('scale-node-' || (1 + (i % 12)))::uuid,
        4,
        'caught_up',
        'steady',
        timestamp with time zone '2026-12-22 18:00:00+00',
        4,
        4,
        'scale-fence-' || i,
        true,
        timestamp with time zone '2026-12-22 19:00:00+00',
        'scale-holder-' || i,
        timestamp with time zone '2026-12-22 18:00:00+00'
      from generate_series(1, 30) i
    `);
    await tx.unsafe(`
      insert into writer_fences (partition_key, active_epoch, previous_epoch, fenced_at, fenced_by, updated_at, fencing_token, authority_valid_until)
      select
        'scale-part-' || lpad(i::text, 2, '0'),
        4, 3,
        timestamp with time zone '2026-12-22 17:55:00+00',
        'scale-fixture',
        timestamp with time zone '2026-12-22 17:55:00+00',
        'scale-fence-' || i,
        timestamp with time zone '2026-12-22 19:00:00+00'
      from generate_series(1, 30) i
    `);
    await tx.unsafe(`
      insert into partition_replication_state (partition_key, target_node_id, writer_node_id, writer_epoch, last_change_id, last_change_xid, updated_at)
      select
        'scale-part-' || lpad(i::text, 2, '0'),
        md5('scale-node-' || (1 + ((i + 1) % 12)))::uuid,
        md5('scale-node-' || (1 + (i % 12)))::uuid,
        4,
        100000 + i * 100,
        50000 + i,
        timestamp with time zone '2026-12-22 18:00:00+00'
      from generate_series(1, 30) i
    `);
    // Revoked and active realtime sessions (200 rows).
    await tx.unsafe(`
      insert into realtime_sessions (id, user_id, session_id, provider_node_id, provider_kind, connection_id, channels, state, connected_at, last_seen_at, expires_at, revoked_at, ended_at)
      select
        md5('scale-rt-' || i)::uuid,
        'scale-u-' || lpad(i::text, 4, '0'),
        'scale-sess-' || lpad(i::text, 4, '0'),
        md5('scale-node-' || (1 + (i % 12)))::uuid,
        'ably',
        'scale-conn-' || i,
        jsonb_build_array('chatmesh:user:scale-u-' || lpad(i::text, 4, '0')),
        case when i > 100 then 'revoked' else 'active' end,
        timestamp with time zone '2026-12-22 12:00:00+00',
        timestamp with time zone '2026-12-22 12:05:00+00',
        timestamp with time zone '2026-12-22 13:00:00+00',
        case when i > 100 then timestamp with time zone '2026-12-22 12:30:00+00' else null end,
        case when i > 100 then timestamp with time zone '2026-12-22 12:30:00+00' else null end
      from generate_series(1, 200) i
    `);
    // 50 completed deletion jobs for deleted users.
    await tx.unsafe(`
      insert into deletion_jobs (id, subject_type, subject_id, object_key, reason, status, attempts, created_at, completed_at)
      select
        md5('scale-del-' || i)::uuid,
        'user',
        'scale-u-' || lpad((950 + i)::text, 4, '0'),
        'scale/deleted/scale-u-' || lpad((950 + i)::text, 4, '0'),
        'account_deletion',
        'done',
        1,
        timestamp with time zone '2026-11-20 00:00:00+00',
        timestamp with time zone '2026-11-20 00:05:00+00'
      from generate_series(1, 50) i
    `);
    // Media authorization intents: 500 completed (linked to image messages) + 50 pending.
    await tx.unsafe(`
      insert into attachment_intents (user_id, object_key, kind, expected_mime, expected_size, status, message_id, expires_at, created_at, completed_at)
      select
        m.sender,
        'scale/' || m.m || '/' || m.s || '.jpg',
        'image',
        'image/jpeg',
        2048,
        'completed',
        m.id,
        timestamp with time zone '2026-12-21 00:00:00+00',
        timestamp with time zone '2026-12-20 00:00:00+00',
        timestamp with time zone '2026-12-20 00:05:00+00'
      from (
        select
          md5('scale-msg-' || mm || '-' || ss)::uuid as id,
          case when ss % 2 = 0 then 'scale-u-' || lpad((mm * 2)::text, 4, '0') else 'scale-u-' || lpad((mm * 2 - 1)::text, 4, '0') end as sender,
          mm as m,
          ss as s
        from generate_series(1, 250) mm
        cross join generate_series(25, 100, 25) ss
      ) m
    `);
    await tx.unsafe(`
      insert into attachment_intents (user_id, object_key, kind, expected_mime, expected_size, status, expires_at, created_at)
      select
        'scale-u-' || lpad(i::text, 4, '0'),
        'scale/pending/' || i || '.jpg',
        'image',
        'image/jpeg',
        4096,
        'pending',
        timestamp with time zone '2027-01-01 00:00:00+00',
        timestamp with time zone '2026-12-22 00:00:00+00'
      from generate_series(1, 50) i
    `);

    const counts = await tx.unsafe(`
      select 'users' as table_name, count(*)::int as rows from users
      union all select 'sessions', count(*)::int from sessions
      union all select 'accounts', count(*)::int from accounts
      union all select 'matches', count(*)::int from matches
      union all select 'messages', count(*)::int from messages
      union all select 'message_events', count(*)::int from message_events
      union all select 'conversation_streams', count(*)::int from conversation_streams
      union all select 'conversation_inbox', count(*)::int from conversation_inbox
      union all select 'outbox_events', count(*)::int from outbox_events
      union all select 'provider_nodes', count(*)::int from provider_nodes
      union all select 'provider_quota_samples', count(*)::int from provider_quota_samples
      union all select 'database_placements', count(*)::int from database_placements
      union all select 'writer_fences', count(*)::int from writer_fences
      union all select 'partition_replication_state', count(*)::int from partition_replication_state
      union all select 'realtime_sessions', count(*)::int from realtime_sessions
      union all select 'deletion_jobs', count(*)::int from deletion_jobs
      union all select 'attachment_intents', count(*)::int from attachment_intents
      order by table_name
    `);
    return counts as unknown as { table_name: string; rows: number }[];
  });
  await sql.end();
  console.log(
    JSON.stringify(
      {
        ok: true,
        database: dbName,
        migrations,
        totalRows: seeded.reduce((sum, row) => sum + Number(row.rows), 0),
        seededAt: new Date().toISOString(),
        seedDurationMs: Date.now() - startedAt,
        tables: seeded,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(
    "restore-scale-fixture failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});

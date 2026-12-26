/**
 * Deterministic DR fixture covering the data classes required by the
 * NOVA-independent restore drill. Loopback databases only.
 *
 * Usage: DATABASE_URL=postgres://... npx tsx scripts/chatmesh/dr-fixture.ts
 */
import postgres from "postgres";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required");
const parsed = new URL(url);
if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
  throw new Error("dr-fixture refuses a non-loopback DATABASE_URL");
}
const sql = postgres(url, { max: 1 });
const MATCH_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const PROVIDER_ID = "bbbbbbbb-2222-4222-8222-222222222222";

async function main() {
  await assertDatabaseTarget({ url, operation: "dr-fixture" });
  await sql`insert into users (id, name, email, email_verified, dob, age_verified_at, gender, consent_at)
    values
      ('dr-u1', 'DR User 1', 'dr1@dr.invalid', true, '2003-01-01', now(), 'man', now()),
      ('dr-u2', 'DR User 2', 'dr2@dr.invalid', true, '2003-01-01', now(), 'woman', now()),
      ('dr-deleted', 'DR Deleted', 'deleted@dr.invalid', true, '2003-01-01', now(), 'man', now())`;
  await sql`update users set deleted_at = now(), email = 'deleted+dr@dr.invalid' where id = 'dr-deleted'`;
  await sql`insert into matches (id, user_a, user_b, source)
    values (${MATCH_ID}, 'dr-u1', 'dr-u2', 'pair')`;
  await sql`insert into conversation_streams (conversation_id, last_sequence, min_replay_sequence)
    values (${MATCH_ID}, 2, 1)`;
  const msg1 = "cccccccc-3333-4333-8333-333333333333";
  const msg2 = "dddddddd-4444-4444-8444-444444444444";
  await sql`insert into messages (id, match_id, sender, body, kind, sequence, client_id, read_at)
    values
      (${msg1}, ${MATCH_ID}, 'dr-u1', 'dr message one', 'text', 1, 'dr-client-1', now()),
      (${msg2}, ${MATCH_ID}, 'dr-u2', 'dr message two', 'text', 2, 'dr-client-2', null)`;
  await sql`insert into message_events (event_id, conversation_id, sequence, type, entity_id, actor_id, revision, payload)
    values
      ('eeeeeeee-5555-4555-8555-555555555555', ${MATCH_ID}, 1, 'message.created', ${msg1}, 'dr-u1', 1, '{"sequence":1}'::jsonb),
      ('ffffffff-6666-4666-8666-666666666666', ${MATCH_ID}, 2, 'message.created', ${msg2}, 'dr-u2', 1, '{"sequence":2}'::jsonb)`;
  await sql`insert into conversation_inbox (match_id, user_id, last_read_sequence, last_delivered_sequence)
    values (${MATCH_ID}, 'dr-u1', 1, 2), (${MATCH_ID}, 'dr-u2', 2, 2)`;
  await sql`insert into idempotency_keys (user_id, key, scope, scope_id, payload_hash, status, response)
    values ('dr-u1', 'dr-idem-key-1', 'message', ${MATCH_ID}, 'sha256:dr-fixture', 'completed', '{"ok":true}'::jsonb)`;
  await sql`insert into deletion_jobs (id, subject_type, subject_id, object_key, reason, status, completed_at)
    values ('11111111-7777-4777-8777-777777777777', 'user', 'dr-deleted', 'deleted/user/dr-deleted', 'account_deletion', 'done', now())`;
  await sql`insert into provider_nodes (id, kind, name, roles, capabilities, priority, state, owner_approved, quota_scope, config, schema_version, version, verified_at, verified_by)
    values (${PROVIDER_ID}, 'ably', 'dr-provider', '["realtime"]'::jsonb, '{"dr":true}'::jsonb, 10, 'healthy', true, 'account', '{}'::jsonb, 21, 1, now(), 'dr-fixture')`;
  await sql`insert into realtime_sessions (id, user_id, provider_node_id, provider_kind, connection_id, channels, state, expires_at, revoked_at)
    values ('22222222-8888-4888-8888-888888888888', 'dr-u1', ${PROVIDER_ID}, 'ably', 'dr-conn-1', '["chatmesh:user:dr-u1"]'::jsonb, 'revoked', now() + interval '1 hour', now())`;
  await sql`insert into database_placements (id, partition_key, canonical_node_id, writer_node_id, route_epoch, replication_state, migration_state, version, ownership_epoch, fencing_token, failover_eligible, authority_holder)
    values ('33333333-9999-4999-8999-999999999999', 'dr-partition', ${PROVIDER_ID}, ${PROVIDER_ID}, 1, 'caught_up', 'steady', 1, 1, 'dr-token', false, 'dr-holder')`;
  const counts = await sql`
    select
      (select count(*)::int from messages) as messages,
      (select count(*)::int from message_events) as message_events,
      (select count(*)::int from conversation_inbox) as receipts_inbox,
      (select count(*)::int from idempotency_keys) as idempotency_keys,
      (select count(*)::int from deletion_jobs) as deletion_tombstones,
      (select count(*)::int from realtime_sessions where revoked_at is not null) as session_revocations,
      (select count(*)::int from provider_nodes) as provider_registry,
      (select count(*)::int from database_placements) as database_placements`;
  console.log(JSON.stringify({ ok: true, matchId: MATCH_ID, counts: counts[0] }));
  await sql.end();
}
main().catch(async (error) => {
  console.error("dr-fixture failed:", error instanceof Error ? error.message : error);
  await sql.end().catch(() => undefined);
  process.exit(1);
});

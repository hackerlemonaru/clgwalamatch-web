/**
 * Deterministic disposable browser-E2E fixture on a loopback database.
 * Creates 4 verified users, one matched conversation, and a discover candidate.
 * Usage: DATABASE_URL=postgres://... npx tsx scripts/chatmesh/e2e-fixture.ts
 */
import postgres from "postgres";
import { hashPassword } from "better-auth/crypto";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import { resetDisposableConversation } from "@/lib/chatmesh/testing/fixture-cleanup";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required");
const parsed = new URL(url);
if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
  throw new Error("e2e-fixture refuses non-loopback DATABASE_URL");
}
const sql = postgres(url, { max: 1 });
const PASSWORD = "E2ePass123!";
export const MATCH_ID = "9237f358-beef-4369-908c-549cc273a021";

async function main() {
  await assertDatabaseTarget({ url, operation: "e2e-fixture" });
  await sql`insert into colleges (id, name, city, state, metro, verified, students_approx)
    values (1, 'E2E Test College', 'New Delhi', 'Delhi', 'Delhi', true, 1000)
    on conflict (id) do nothing`;
  const users = [
    { id: "e2e-u1", name: "E2E Viewer", email: "e2e1@test.invalid", gender: "man" },
    { id: "e2e-u2", name: "E2E Partner", email: "e2e2@test.invalid", gender: "woman" },
    { id: "e2e-u3", name: "E2E User 3", email: "e2e3@test.invalid", gender: "man" },
    { id: "e2e-u4", name: "E2E Candidate", email: "e2e4@test.invalid", gender: "woman" },
    {
      id: "e2e-u5",
      name: "E2E Candidate 2",
      email: "e2e5@test.invalid",
      gender: "woman",
    },
  ];
  const pw = await hashPassword(PASSWORD);
  for (const u of users) {
    await sql`insert into users (id, name, email, email_verified, dob, age_verified_at, college_id, gender, consent_at)
      values (${u.id}, ${u.name}, ${u.email}, true, '2003-05-01', now(), 1, ${u.gender}, now())
      on conflict (id) do update set name = excluded.name, email = excluded.email,
        age_verified_at = now(), deleted_at = null, account_status = 'active', gender = excluded.gender,
        college_id = 1, dob = '2003-05-01', consent_at = coalesce(users.consent_at, now())`;
    await sql`insert into accounts (id, account_id, provider_id, user_id, password, created_at, updated_at)
      values (${`acc-${u.id}`}, ${u.id}, 'credential', ${u.id}, ${pw}, now(), now())
      on conflict (id) do update set password = excluded.password, updated_at = now()`;
    await sql`insert into sessions (id, expires_at, token, user_id, created_at, updated_at)
      values (${`seed-${u.id}`}, now() + interval '1 day', ${`seed-${u.id}`}, ${u.id}, now(), now())
      on conflict (id) do nothing`;
    await sql`insert into profiles (user_id, year, branch, prompts, looking_for, bio, updated_at)
      values (${u.id}, 3, 'Computer Science', ${sql.json([
        { prompt: "A perfect weekend", answer: "Music and street food" },
        { prompt: "My simple pleasure", answer: "Sunset walks" },
        { prompt: "Together we could", answer: "Try every cafe" },
      ])}, 'friends', 'Deterministic E2E fixture', now())
      on conflict (user_id) do update set prompts = excluded.prompts, looking_for = excluded.looking_for, updated_at = now()`;
    const existingPhoto =
      await sql`select id from photos where user_id = ${u.id} limit 1`;
    if (existingPhoto.length === 0) {
      await sql`insert into photos (user_id, r2_key, ord, reviewed)
        values (${u.id}, 'e2e/partner-probe.jpg', 0, true)`;
    }
  }
  const a = "e2e-u1";
  const b = "e2e-u2";
  await sql`delete from blocks where blocker in ('e2e-u1', 'e2e-u2', 'e2e-u3', 'e2e-u4', 'e2e-u5') or blocked in ('e2e-u1', 'e2e-u2', 'e2e-u3', 'e2e-u4', 'e2e-u5')`;
  // B111/B115: reset the disposable conversation in one transaction so
  // messages and their message.created events are never partially deleted.
  await resetDisposableConversation(url as string, MATCH_ID);
  await sql`insert into matches (id, user_a, user_b, source)
    values (${MATCH_ID}, ${a}, ${b}, 'pair') on conflict (id) do nothing`;
  await sql`insert into conversation_streams (conversation_id, last_sequence, min_replay_sequence)
    values (${MATCH_ID}, 0, 1) on conflict (conversation_id) do update set last_sequence = 0, min_replay_sequence = 1, updated_at = now()`;
  for (const uid of ["e2e-u1", "e2e-u2"]) {
    await sql`insert into conversation_inbox (match_id, user_id, last_activity_at)
      values (${MATCH_ID}, ${uid}, now()) on conflict (match_id, user_id) do nothing`;
  }
  // Ensure fixture is not deleted/tombstoned from a previous run.
  await sql`delete from deletion_jobs where subject_id in (${"e2e-u1"}, ${"e2e-u2"}, ${"e2e-u3"}, ${"e2e-u4"})`;
  // Fresh session revocation table rows do not affect fixture login.
  console.log(
    JSON.stringify({
      ok: true,
      matchId: MATCH_ID,
      users: users.map((u) => u.email),
      password: PASSWORD,
    }),
  );
  await sql.end();
}
main().catch(async (error) => {
  console.error("e2e-fixture failed:", error instanceof Error ? error.message : error);
  await sql.end().catch(() => undefined);
  process.exit(1);
});

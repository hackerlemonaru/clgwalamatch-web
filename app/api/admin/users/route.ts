import { desc, eq, ilike, or, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { adminApiGuard } from "@/lib/admin/access";
import { getDb } from "@/lib/db";
import { colleges, profiles, users } from "@/lib/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Admin user search. 404 for anyone not on the allowlist (adminApiGuard), so a
 * normal account cannot even confirm the route exists.
 *
 * Filters mirror the "Match anyone with anyone" sheet: gender, college, branch,
 * year, verified-only and active-only. Gender is not a stored column, so it is
 * derived from the name prefix the profile used at signup ("Ms."/"Mr."); when
 * it is absent the person is only returned when no gender filter is set.
 */
export async function GET(request: Request) {
  const blocked = await adminApiGuard(request);
  if (blocked) return blocked;

  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  const id = (url.searchParams.get("id") ?? "").trim();
  const collegeId = Number(url.searchParams.get("collegeId") ?? "");
  const branch = (url.searchParams.get("branch") ?? "").trim();
  const year = Number(url.searchParams.get("year") ?? "");
  const gender = (url.searchParams.get("gender") ?? "").trim();
  const verifiedOnly = url.searchParams.get("verified") === "1";
  const activeOnly = url.searchParams.get("active") === "1";
  const exclude = (url.searchParams.get("exclude") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  const where = [
    id
      ? eq(users.id, id)
      : q
        ? or(
            ilike(users.name, `%${q}%`),
            ilike(users.email, `%${q}%`),
            ilike(colleges.name, `%${q}%`),
          )
        : undefined,
    Number.isFinite(collegeId) && collegeId > 0
      ? eq(users.collegeId, collegeId)
      : undefined,
    branch ? ilike(profiles.branch, `%${branch}%`) : undefined,
    Number.isFinite(year) && year > 0 ? eq(profiles.year, year) : undefined,
    gender === "woman" || gender === "man" || gender === "other"
      ? eq(users.gender, gender)
      : undefined,
    verifiedOnly ? sql`${users.ageVerifiedAt} is not null` : undefined,
    activeOnly ? eq(users.accountStatus, "active") : undefined,
    exclude.length > 0 ? sql`${users.id} <> all(${exclude})` : undefined,
  ].filter(Boolean);

  const rows = await getDb()
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      collegeName: colleges.name,
      branch: profiles.branch,
      year: profiles.year,
      gender: users.gender,
      status: users.accountStatus,
    })
    .from(users)
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .where(where.length > 0 ? sql.join(where, sql` and `) : undefined)
    .orderBy(desc(users.createdAt))
    .limit(40);

  return NextResponse.json({ ok: true, data: { users: rows } });
}

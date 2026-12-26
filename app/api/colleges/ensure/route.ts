import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { colleges } from "@/lib/db/schema";
import { clientIp } from "@/lib/http/client-ip";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  id: z.number().int().min(1).max(500_000),
  name: z.string().trim().min(3).max(200),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().min(1).max(120),
});

/** State → metro fallback; keeps every bucket inside India. */
const STATE_METRO: Record<string, string> = {
  "andhra pradesh": "Vijayawada",
  "arunachal pradesh": "Itanagar",
  assam: "Guwahati",
  bihar: "Patna",
  chhattisgarh: "Raipur",
  goa: "Goa",
  gujarat: "Ahmedabad",
  haryana: "Chandigarh",
  "himachal pradesh": "Shimla",
  jharkhand: "Ranchi",
  karnataka: "Bengaluru",
  kerala: "Thiruvananthapuram",
  "madhya pradesh": "Bhopal",
  maharashtra: "Mumbai",
  manipur: "Imphal",
  meghalaya: "Shillong",
  mizoram: "Aizawl",
  nagaland: "Kohima",
  odisha: "Bhubaneswar",
  punjab: "Chandigarh",
  rajasthan: "Jaipur",
  sikkim: "Gangtok",
  "tamil nadu": "Chennai",
  telangana: "Hyderabad",
  tripura: "Agartala",
  "uttar pradesh": "Lucknow",
  uttarakhand: "Dehradun",
  "west bengal": "Kolkata",
  delhi: "Delhi NCR",
  chandigarh: "Chandigarh",
  puducherry: "Puducherry",
  "jammu and kashmir": "Jammu",
  ladakh: "Leh",
};

/**
 * Materializes the chosen college row.
 *
 * The typeahead cites 70k institutions but the `colleges` table only needs the
 * ones someone actually picked. The insert is idempotent and only ever creates
 * a row; a conflicting id is left exactly as it is.
 */
export async function POST(request: Request) {
  const ip = clientIp(request);
  if (!(await checkLimit("signup", `college:${ip}`))) {
    return NextResponse.json({ ok: false, code: "RATE_LIMITED" }, { status: 429 });
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }

  const { id, name, city, state } = parsed.data;
  const metro = STATE_METRO[state.toLowerCase()] ?? "Other";

  await getDb()
    .insert(colleges)
    .values({ id, name, city, state, metro, verified: true })
    .onConflictDoNothing({ target: colleges.id });

  return NextResponse.json({ ok: true, data: { id } });
}

import { asc } from "drizzle-orm";
import type { Metadata } from "next";
import { getDb } from "@/lib/db";
import { colleges } from "@/lib/db/schema";
import { googleAuthEnabled } from "@/lib/env";
import { SignupForm } from "./signup-form";

export const metadata: Metadata = { title: "Create your profile" };
export const dynamic = "force-dynamic";

export default async function SignupPage() {
  const collegeOptions = await getDb()
    .select({ id: colleges.id, name: colleges.name, city: colleges.city })
    .from(colleges)
    .orderBy(asc(colleges.name));

  return <SignupForm colleges={collegeOptions} googleEnabled={googleAuthEnabled()} />;
}

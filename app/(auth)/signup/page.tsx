import { asc } from "drizzle-orm";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { isAgeVerified } from "@/lib/auth/verified";
import { getDb } from "@/lib/db";
import { colleges } from "@/lib/db/schema";
import { googleAuthEnabled } from "@/lib/env";
import { AuthMark } from "@/components/ui/auth-mark";
import { SignupForm } from "./signup-form";

export const metadata: Metadata = { title: "Create your profile" };
export const dynamic = "force-dynamic";

export default async function SignupPage() {
  /**
   * Signup is for people who are not signed in yet. A session that already
   * exists used to see the whole create-account form again — and any legal link
   * plus "back" could drop them into the app from a page that says "create
   * your profile". Signed in means the next step is the product, or the age
   * gate if that has not been passed yet.
   */
  const session = await getSession();
  if (session?.user) {
    redirect((await isAgeVerified(session.user.id)) ? "/discover" : "/onboarding/age");
  }

  const collegeOptions = await getDb()
    .select({ id: colleges.id, name: colleges.name, city: colleges.city })
    .from(colleges)
    .orderBy(asc(colleges.name));

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      <SignupForm colleges={collegeOptions} googleEnabled={googleAuthEnabled()} />
    </div>
  );
}

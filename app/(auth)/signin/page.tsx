import type { Metadata } from "next";
import { googleAuthEnabled } from "@/lib/env";
import { SigninForm } from "./signin-form";

export const metadata: Metadata = { title: "Log in" };
export const dynamic = "force-dynamic";

export default async function SigninPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  // Only same-origin relative paths are accepted as a post-login destination.
  const safeNext =
    next && next.startsWith("/") && !next.startsWith("//") ? next : "/discover";

  return <SigninForm next={safeNext} googleEnabled={googleAuthEnabled()} />;
}

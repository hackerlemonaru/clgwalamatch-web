import type { Metadata } from "next";
import { AuthMark } from "@/components/ui/auth-mark";
import { ForgotPasswordForm } from "./forgot-password-form";

export const metadata: Metadata = { title: "Forgot password" };
export const dynamic = "force-dynamic";

export default async function ForgotPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string }>;
}) {
  const { email } = await searchParams;
  const initialEmail = typeof email === "string" && email.length <= 254 ? email : "";

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      <ForgotPasswordForm initialEmail={initialEmail} />
    </div>
  );
}

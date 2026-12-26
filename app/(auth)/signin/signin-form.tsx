"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { GoogleButton } from "@/components/app/google-button";
import { VerifyEmailWait } from "@/components/app/verify-email-wait";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth/client";
import { isErrorCode, WARM_COPY } from "@/lib/contracts/result";

export function SigninForm({
  next,
  googleEnabled,
}: {
  next: string;
  googleEnabled: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set when Better Auth answers that the email still has to be confirmed. */
  const [verification, setVerification] = useState<{
    email: string;
    password: string;
  } | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    setPending(true);

    const { error: authError } = await authClient.signIn.email({
      email,
      password,
    });

    if (authError) {
      setPending(false);
      const code = String(authError.code ?? "");
      // Better Auth also mails a fresh confirmation link on this attempt
      // (sendOnSignIn). The waiting screen lets the student resend or wait.
      if (code === "EMAIL_NOT_VERIFIED") {
        setVerification({ email, password });
        return;
      }
      setError(
        isErrorCode(code)
          ? WARM_COPY[code]
          : "Email or password didn't match. Try again?",
      );
      return;
    }

    router.replace(next);
    router.refresh();
  }

  if (verification) {
    return (
      <VerifyEmailWait
        email={verification.email}
        password={verification.password}
        next={next}
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">Welcome back</h1>
        <p className="text-muted text-sm">Log in and pick up where you left off.</p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input
          name="email"
          type="email"
          inputMode="email"
          label="Email"
          autoComplete="email"
          placeholder="you@college.edu"
        />
        <Input
          name="password"
          type="password"
          label="Password"
          autoComplete="current-password"
        />
        <div className="-mt-1 flex justify-end">
          <Link
            href="/forgot-password"
            className="text-muted hover:text-ink text-xs underline underline-offset-2"
          >
            Forgot password?
          </Link>
        </div>

        {error ? (
          <p
            role="alert"
            className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm"
          >
            {error}
          </p>
        ) : null}

        <Button type="submit" fullWidth loading={pending}>
          Log in
        </Button>
      </form>

      {googleEnabled ? (
        <div className="flex flex-col gap-3">
          <div className="text-disabled flex items-center gap-3 text-xs">
            <span className="bg-line h-px flex-1" />
            or
            <span className="bg-line h-px flex-1" />
          </div>
          <GoogleButton
            label="Continue with Google"
            // Same-origin only: `/signin?next=//evil.com` never reaches Google.
            next={next}
          />
        </div>
      ) : null}

      <p className="text-muted text-center text-sm">
        New here?{" "}
        <Link
          href="/signup"
          className="text-accent font-semibold underline-offset-4 hover:underline"
        >
          Create your profile
        </Link>
      </p>
    </div>
  );
}

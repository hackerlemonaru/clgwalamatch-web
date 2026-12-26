"use client";

import { Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth/client";

const RESEND_COOLDOWN_S = 30;

export function ForgotPasswordForm({ initialEmail = "" }: { initialEmail?: string }) {
  const [email, setEmail] = useState(initialEmail);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(
      () => setCooldown((value) => Math.max(0, value - 1)),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  async function send(targetEmail: string) {
    if (pending || cooldown > 0) return;
    const trimmed = targetEmail.trim();
    if (!trimmed.includes("@")) {
      setError("Enter the email you signed up with.");
      return;
    }
    setError(null);
    setPending(true);
    const { error: authError } = await authClient.requestPasswordReset({
      email: trimmed,
      redirectTo: "/reset-password",
    });
    setPending(false);
    if (authError) {
      if (authError.status === 429) {
        setError("Easy there — give it a minute and try again.");
        return;
      }
      setError("We couldn't send the email just now. Try again in a moment.");
      return;
    }
    setSent(true);
    setCooldown(RESEND_COOLDOWN_S);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(email);
  }

  if (sent) {
    return (
      <div className="flex flex-col gap-5">
        <header className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">Check your inbox</h1>
          <p className="text-muted text-sm leading-relaxed">
            If an account exists for{" "}
            <span className="text-ink font-semibold">{email.trim()}</span>, we sent a
            password reset link. It works for 1 hour and can be used once.
          </p>
        </header>

        <div className="card flex flex-col gap-3 rounded-3xl p-4">
          <p className="text-ink/85 text-sm">
            Open the link in the email and choose a new password.
          </p>
          <p className="text-disabled text-[11px] leading-relaxed">
            Don&apos;t see it? Check Spam or Promotions. If you signed up with Google and
            never set a password, use Continue with Google instead.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void send(email)}
          disabled={cooldown > 0 || pending}
          className="border-line text-ink active:bg-raised flex h-12 w-full items-center justify-center gap-2 rounded-full border font-medium transition-transform duration-150 active:scale-[0.99] disabled:opacity-50"
        >
          {pending ? (
            <Loader2 size={15} className="animate-spin" aria-hidden />
          ) : (
            <RefreshCw size={15} aria-hidden />
          )}
          {cooldown > 0 ? `Resend email in ${cooldown}s` : "Resend email"}
        </button>

        {error ? (
          <p role="alert" className="text-danger text-center text-xs">
            {error}
          </p>
        ) : null}

        <Link
          href="/signin"
          className="text-muted text-center text-sm underline underline-offset-4"
        >
          Back to log in
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">Forgot your password?</h1>
        <p className="text-muted text-sm leading-relaxed">
          Enter the email on your account. We&apos;ll send a link to choose a new
          password.
        </p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input
          name="email"
          type="email"
          inputMode="email"
          label="Email"
          autoComplete="email"
          placeholder="you@college.edu"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
            if (error) setError(null);
          }}
        />

        {error ? (
          <p
            role="alert"
            className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm"
          >
            {error}
          </p>
        ) : null}

        <Button type="submit" fullWidth loading={pending}>
          Send reset link
        </Button>
      </form>

      <p className="text-muted text-center text-sm">
        Remembered it?{" "}
        <Link
          href="/signin"
          className="text-accent font-semibold underline-offset-4 hover:underline"
        >
          Log in
        </Link>
      </p>
    </div>
  );
}

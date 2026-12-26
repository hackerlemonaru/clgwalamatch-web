"use client";

import { Check } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth/client";

export function ResetPasswordForm({ token }: { token: string }) {
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    const confirm = String(form.get("confirm") ?? "");

    const nextErrors: Record<string, string> = {};
    if (password.length < 8) nextErrors.password = "At least 8 characters.";
    if (confirm !== password) nextErrors.confirm = "Both passwords need to match.";
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }
    setFieldErrors({});
    setPending(true);

    const { error: authError } = await authClient.resetPassword({
      newPassword: password,
      token,
    });
    setPending(false);

    if (authError) {
      const code = String(authError.code ?? "");
      if (code === "INVALID_TOKEN") {
        setExpired(true);
        return;
      }
      if (code === "PASSWORD_TOO_SHORT") {
        setFieldErrors({ password: "At least 8 characters." });
        return;
      }
      if (code === "PASSWORD_TOO_LONG") {
        setFieldErrors({ password: "That password is too long." });
        return;
      }
      setError("We couldn't update your password just now. Try again in a moment.");
      return;
    }
    setDone(true);
  }

  if (done) {
    return (
      <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
        <span className="bg-success/12 text-success grid size-16 place-items-center rounded-full">
          <Check size={32} strokeWidth={2.4} aria-hidden />
        </span>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">Password updated</h1>
          <p className="text-muted text-sm leading-relaxed">
            Your new password is saved. Log in with it to continue.
          </p>
        </div>
        <Link
          href="/signin"
          className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
        >
          Log in
        </Link>
      </div>
    );
  }

  if (expired) {
    return (
      <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">This link has expired</h1>
          <p className="text-muted text-sm leading-relaxed">
            Reset links work for 1 hour and can be used once. Request a fresh one.
          </p>
        </div>
        <Link
          href="/forgot-password"
          className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
        >
          Request a new link
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">Choose a new password</h1>
        <p className="text-muted text-sm leading-relaxed">
          Pick something only you know. 8 characters minimum.
        </p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input
          name="password"
          type="password"
          label="New password"
          autoComplete="new-password"
          hint="8 characters minimum."
          error={fieldErrors.password}
        />
        <Input
          name="confirm"
          type="password"
          label="Confirm new password"
          autoComplete="new-password"
          error={fieldErrors.confirm}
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
          Save new password
        </Button>
      </form>

      <p className="text-muted text-center text-sm">
        <Link
          href="/signin"
          className="text-accent font-semibold underline-offset-4 hover:underline"
        >
          Back to log in
        </Link>
      </p>
    </div>
  );
}

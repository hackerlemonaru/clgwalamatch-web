"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth/client";
import { isErrorCode, WARM_COPY } from "@/lib/contracts/result";

type CollegeOption = { id: number; name: string; city: string };

export function SignupForm({
  colleges,
  googleEnabled,
}: {
  colleges: CollegeOption[];
  googleEnabled: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const dob = String(form.get("dob") ?? "");
    const collegeIdRaw = String(form.get("collegeId") ?? "");

    const nextFieldErrors: Record<string, string> = {};
    if (name.length < 2) nextFieldErrors.name = "What should people call you?";
    if (!email.includes("@")) nextFieldErrors.email = "That email looks incomplete.";
    if (password.length < 8) nextFieldErrors.password = "At least 8 characters.";
    if (!dob) nextFieldErrors.dob = "We need your date of birth.";
    if (!collegeIdRaw) nextFieldErrors.collegeId = "Pick your college.";

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      return;
    }
    setFieldErrors({});
    setPending(true);

    const { error: authError } = await authClient.signUp.email({
      name,
      email,
      password,
      dob,
      collegeId: Number(collegeIdRaw),
    });

    if (authError) {
      setPending(false);
      const code = String(authError.code ?? "");
      setError(
        isErrorCode(code)
          ? WARM_COPY[code]
          : (authError.message ?? "That didn't go through. Try once more."),
      );
      return;
    }

    router.replace("/onboarding");
    router.refresh();
  }

  async function continueWithGoogle() {
    setPending(true);
    await authClient.signIn.social({ provider: "google", callbackURL: "/discover" });
    setPending(false);
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">Create your profile</h1>
        <p className="text-muted text-sm">
          Takes about a minute. Your date of birth stays private — we only use it to keep
          this 18+.
        </p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input
          name="name"
          label="Name"
          autoComplete="name"
          placeholder="Aarav"
          error={fieldErrors.name}
        />
        <Input
          name="email"
          type="email"
          inputMode="email"
          label="Email"
          autoComplete="email"
          placeholder="you@college.edu"
          error={fieldErrors.email}
        />
        <Input
          name="password"
          type="password"
          label="Password"
          autoComplete="new-password"
          hint="8 characters minimum."
          error={fieldErrors.password}
        />
        <Input
          name="dob"
          type="date"
          label="Date of birth"
          autoComplete="bday"
          error={fieldErrors.dob}
        />

        <div className="flex flex-col gap-1.5">
          <label htmlFor="collegeId" className="text-muted text-sm font-medium">
            College
          </label>
          <select
            id="collegeId"
            name="collegeId"
            defaultValue=""
            aria-invalid={fieldErrors.collegeId ? true : undefined}
            className={[
              "bg-surface text-ink h-12 w-full appearance-none rounded-xl border px-4",
              fieldErrors.collegeId ? "border-danger" : "border-line",
            ].join(" ")}
          >
            <option value="" disabled>
              Select your college
            </option>
            {colleges.map((college) => (
              <option key={college.id} value={college.id}>
                {college.name} — {college.city}
              </option>
            ))}
          </select>
          {fieldErrors.collegeId ? (
            <p role="alert" className="text-danger text-xs">
              {fieldErrors.collegeId}
            </p>
          ) : null}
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
          Create my profile
        </Button>
        <p className="text-disabled text-center text-xs">
          By joining you confirm you are 18 or older.
        </p>
      </form>

      {googleEnabled ? (
        <div className="flex flex-col gap-3">
          <div className="text-disabled flex items-center gap-3 text-xs">
            <span className="bg-line h-px flex-1" />
            or
            <span className="bg-line h-px flex-1" />
          </div>
          <Button
            type="button"
            variant="ghost"
            fullWidth
            onClick={continueWithGoogle}
            disabled={pending}
          >
            Continue with Google
          </Button>
        </div>
      ) : null}
    </div>
  );
}

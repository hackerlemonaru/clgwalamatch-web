"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { VerifyEmailWait } from "@/components/app/verify-email-wait";
import { GoogleButton } from "@/components/app/google-button";
import { Button } from "@/components/ui/button";
import { CollegeCombobox } from "@/components/ui/college-combobox";
import { DobField } from "@/components/ui/dob-field";
import { Input } from "@/components/ui/input";
import { PickerField } from "@/components/ui/picker-field";
import { authClient } from "@/lib/auth/client";
import { ensureCollegeRow, type PickedCollege } from "@/lib/colleges/client";
import { isErrorCode, WARM_COPY } from "@/lib/contracts/result";

const GENDER_OPTIONS = [
  { value: "woman", label: "Woman" },
  { value: "man", label: "Man" },
  { value: "other", label: "Other / prefer to self-describe" },
] as const;

export function SignupForm({ googleEnabled }: { googleEnabled: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  /**
   * Deliberately NOT persisted and not pre-ticked: consent is a fresh act every
   * time this page is opened. The server refuses a signup whose body does not
   * carry `consent=yes` (lib/auth/server.ts), so this is not cosmetic.
   */
  const [consent, setConsent] = useState(false);
  const [college, setCollege] = useState<PickedCollege | null>(null);
  const [dob, setDob] = useState("");
  const [gender, setGender] = useState("");
  /** Set once the account exists and its confirmation email has been sent. */
  const [waiting, setWaiting] = useState<{ email: string; password: string } | null>(
    null,
  );

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const collegeIdRaw = String(form.get("collegeId") ?? "");

    const nextFieldErrors: Record<string, string> = {};
    if (name.length < 2) nextFieldErrors.name = "What should people call you?";
    if (!email.includes("@")) nextFieldErrors.email = "That email looks incomplete.";
    if (password.length < 8) nextFieldErrors.password = "At least 8 characters.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
      nextFieldErrors.dob = "Enter your full date of birth — day, month and year.";
    }
    if (gender !== "woman" && gender !== "man" && gender !== "other") {
      nextFieldErrors.gender = "Pick one — this is required.";
    }
    if (!collegeIdRaw || !college) nextFieldErrors.collegeId = "Pick your college.";
    if (!consent) {
      nextFieldErrors.consent =
        "Tick the box to continue — it is how we record your consent.";
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      return;
    }
    setFieldErrors({});
    setPending(true);

    // The typeahead cites ~70k institutions; materialize the chosen one before
    // Better Auth inserts the user, so the foreign key is always valid.
    if (college && !(await ensureCollegeRow(college))) {
      setPending(false);
      setError("We couldn't save that college. Pick it again and retry.");
      return;
    }

    const payload = {
      name,
      email,
      password,
      dob,
      gender,
      collegeId: Number(collegeIdRaw),
      /** Read by the user.create.before hook; never a column the client sets. */
      consent: "yes" as const,
      /** Where the link in the confirmation email lands. */
      callbackURL: "/email-verified",
    };

    const { error: authError } = await authClient.signUp.email(
      payload as Parameters<typeof authClient.signUp.email>[0],
    );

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

    // The account exists now. No session yet: the student confirms the link
    // in their inbox first, and this screen signs them in when they do.
    setPending(false);
    setWaiting({ email, password });
  }

  if (waiting) {
    return (
      <VerifyEmailWait
        email={waiting.email}
        password={waiting.password}
        next="/onboarding"
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">Create your profile</h1>
        <p className="text-muted text-sm">
          Takes about a minute. We send a confirmation link to your email. Your date of
          birth stays private — we only use it to keep this 18+.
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

        <DobField
          value={dob}
          onChange={(next) => {
            setDob(next);
            setFieldErrors((current) => ({ ...current, dob: "" }));
          }}
          error={fieldErrors.dob || undefined}
        />

        <PickerField
          label="Gender"
          value={gender}
          options={GENDER_OPTIONS}
          placeholder="Select your gender"
          onChange={(next) => {
            setGender(next);
            setFieldErrors((current) => ({ ...current, gender: "" }));
          }}
          error={fieldErrors.gender || undefined}
        />

        <CollegeCombobox onPick={setCollege} error={fieldErrors.collegeId} />

        {error ? (
          <p
            role="alert"
            className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm"
          >
            {error}
          </p>
        ) : null}

        <div className="flex flex-col gap-1.5 pt-1">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              name="consent"
              value="yes"
              checked={consent}
              onChange={(event) => {
                setConsent(event.target.checked);
                setFieldErrors((current) => ({ ...current, consent: "" }));
              }}
              className="accent-accent border-line mt-0.5 size-[18px] shrink-0 rounded"
              aria-describedby="consent-copy"
              aria-invalid={fieldErrors.consent ? true : undefined}
            />
            <span id="consent-copy" className="text-muted text-[12px] leading-relaxed">
              I agree to the{" "}
              <Link
                href="/legal/privacy"
                className="text-accent underline underline-offset-2"
              >
                Privacy Policy
              </Link>{" "}
              and{" "}
              <Link
                href="/legal/terms"
                className="text-accent underline underline-offset-2"
              >
                Terms of Service
              </Link>
              , and confirm I am 18 or older. I understand my sign-in location is logged
              for campus safety for up to 90 days.
            </span>
          </label>
          {fieldErrors.consent ? (
            <p role="alert" className="text-danger text-xs">
              {fieldErrors.consent}
            </p>
          ) : null}
        </div>

        <Button type="submit" fullWidth loading={pending}>
          Create my profile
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
            label="Sign up with Google"
            // A Google signup arrives with no DOB, so the existing 18+ gate in
            // /onboarding/age still runs before the app opens.
            next="/onboarding/age"
            onStart={() => setPending(true)}
          />
          <p className="text-disabled text-center text-[11px] leading-relaxed">
            Signing up with Google means you accept the Privacy Policy and Terms above.
          </p>
        </div>
      ) : null}
    </div>
  );
}

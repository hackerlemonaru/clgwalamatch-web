"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { verifyAge } from "@/server/actions/age";

export function AgeForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setConsentError(null);

    if (!consent) {
      setConsentError("Tick the box to continue — we need your consent on record.");
      return;
    }

    const form = new FormData(event.currentTarget);
    setPending(true);

    const result = await verifyAge({
      dob: String(form.get("dob") ?? ""),
      consent,
    });
    setPending(false);

    if (!result.ok) {
      setError(result.message);
      return;
    }

    router.replace("/onboarding");
    router.refresh();
  }

  return (
    <div className="flex flex-1 flex-col justify-center gap-6 pb-10">
      <header className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">One thing before we start</h1>
        <p className="text-muted text-sm">
          clgwalamatch is only for people 18 and older. Your date of birth stays private —{" "}
          it is never shown on your profile.
        </p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input name="dob" type="date" label="Date of birth" autoComplete="bday" />

        <div className="flex flex-col gap-1.5">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              name="consent"
              value="yes"
              checked={consent}
              onChange={(event) => {
                setConsent(event.target.checked);
                setConsentError(null);
              }}
              className="accent-accent border-line mt-0.5 size-[18px] shrink-0 rounded"
              aria-describedby="consent-copy"
              aria-invalid={consentError ? true : undefined}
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
          {consentError ? (
            <p role="alert" className="text-danger text-xs">
              {consentError}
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
          Confirm and continue
        </Button>
      </form>
    </div>
  );
}

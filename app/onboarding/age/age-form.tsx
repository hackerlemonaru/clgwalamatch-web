"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { verifyAge } from "@/server/actions/age";

export function AgeForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    setPending(true);

    const result = await verifyAge({ dob: String(form.get("dob") ?? "") });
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
          clgwalamatch is only for people 18 and older. Your date of birth stays private —
          it is never shown on your profile.
        </p>
      </header>

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        <Input name="dob" type="date" label="Date of birth" autoComplete="bday" />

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

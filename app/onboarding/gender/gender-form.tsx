"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { setGender as saveGender } from "@/server/actions/gender";

const OPTIONS = [
  { value: "woman", label: "Woman" },
  { value: "man", label: "Man" },
  { value: "other", label: "Other" },
] as const;

export function GenderForm() {
  const router = useRouter();
  const [gender, setGender] = useState<string>("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!gender) {
      setError("Pick one to continue.");
      return;
    }
    setPending(true);
    setError(null);
    const result = await saveGender({ gender });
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
        <h1 className="text-xl font-bold">One last thing</h1>
        <p className="text-muted text-sm">
          This helps people find you and keeps filters honest. It is required, and you can
          change it later.
        </p>
      </header>

      <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Gender">
        {OPTIONS.map((option) => {
          const active = gender === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => {
                setGender(option.value);
                setError(null);
              }}
              className={[
                "h-14 rounded-2xl border text-[13px] font-bold transition-colors",
                active
                  ? "border-accent bg-accent/14 text-ink"
                  : "border-line bg-surface text-muted",
              ].join(" ")}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm">
          {error}
        </p>
      ) : null}

      <button
        type="button"
        onClick={() => void submit()}
        disabled={pending}
        className="accent-gradient text-canvas h-12 w-full rounded-full text-[15px] font-bold disabled:opacity-60"
      >
        {pending ? "Saving…" : "Continue"}
      </button>
    </div>
  );
}

"use client";

import { ArrowLeft, Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { PhotoUploader } from "@/components/app/photo-uploader";
import { Button } from "@/components/ui/button";
import { CollegeCombobox } from "@/components/ui/college-combobox";
import { Input } from "@/components/ui/input";
import { ensureCollegeRow, type PickedCollege } from "@/lib/colleges/client";
import { completeOnboarding } from "@/server/actions/profile";
type Intent = "dating" | "friends" | "see-where-it-goes";
type PromptDraft = { question: string; answer: string; custom: boolean };

const PROMPT_QUESTIONS = [
  "A class I'd take just for fun",
  "My go-to canteen order",
  "You'll find me on campus at",
  "Unpopular opinion about college",
  "Best place in my city for ₹100",
  "My 2 AM skill",
  "The last thing that made me laugh",
  "Two truths and a lie",
];

const INTENTS: { value: Intent; title: string; body: string }[] = [
  { value: "dating", title: "Dating", body: "Looking for something real, at our pace." },
  {
    value: "friends",
    title: "Friends",
    body: "New people to hang with between lectures.",
  },
  {
    value: "see-where-it-goes",
    title: "See where it goes",
    body: "Open to both. No labels yet.",
  },
];

const STEPS = ["Basics", "Photo", "Prompts", "Intent"] as const;

export function Wizard({
  initialCollege,
  initial,
}: {
  initialCollege: PickedCollege | null;
  initial: {
    name: string;
    collegeId: number | null;
    year: number | null;
    branch: string;
    heightCm: number | null;
    bio: string;
    lookingFor: Intent;
    ageMin: number;
    ageMax: number;
    prompts: { question: string; answer: string }[];
    photos: { id: string; url: string }[];
  };
}) {
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState(initial.name);
  const [collegeId, setCollegeId] = useState<number | null>(initial.collegeId);
  const [college, setCollege] = useState<PickedCollege | null>(initialCollege);
  const [year, setYear] = useState<number | null>(initial.year);
  const [branch, setBranch] = useState(initial.branch);
  const [height, setHeight] = useState(initial.heightCm ? String(initial.heightCm) : "");
  const [bio, setBio] = useState(initial.bio);
  const [photos, setPhotos] = useState(initial.photos);

  const [prompts, setPrompts] = useState<PromptDraft[]>(() => {
    const seeded = initial.prompts.map((prompt) => ({
      ...prompt,
      custom: !PROMPT_QUESTIONS.includes(prompt.question),
    }));
    while (seeded.length < 3) {
      seeded.push({
        question: PROMPT_QUESTIONS[seeded.length] ?? "My 2 AM skill",
        answer: "",
        custom: false,
      });
    }
    return seeded.slice(0, 3);
  });

  const [intent, setIntent] = useState<Intent>(initial.lookingFor);
  const [ageMin, setAgeMin] = useState(initial.ageMin);
  const [ageMax, setAgeMax] = useState(initial.ageMax);

  const canContinue = useMemo(() => {
    if (step === 0)
      return (
        name.trim().length >= 2 &&
        collegeId !== null &&
        year !== null &&
        branch.trim().length >= 2
      );
    if (step === 1) return photos.length >= 1;
    if (step === 2) return prompts.every((prompt) => prompt.answer.trim().length >= 1);
    return ageMin >= 18 && ageMax >= ageMin;
  }, [ageMax, ageMin, branch, collegeId, name, photos.length, prompts, step, year]);

  async function finish() {
    if (collegeId === null || year === null) return;
    setSaving(true);
    setError(null);

    // A college picked from the full directory may not have a row yet. The
    // stored college arrives without a state, so it never needs re-ensuring.
    if (
      college &&
      college.state.length > 0 &&
      college.id !== initial.collegeId &&
      !(await ensureCollegeRow(college))
    ) {
      setSaving(false);
      setError("We couldn't save that college. Pick it again and retry.");
      return;
    }

    const result = await completeOnboarding({
      basics: {
        name: name.trim(),
        collegeId,
        year,
        branch: branch.trim(),
        heightCm: height ? Number(height) : null,
        bio: bio.trim() || undefined,
      },
      prompts: prompts.map((prompt) => ({
        question: prompt.question.trim(),
        answer: prompt.answer.trim(),
      })),
      intent: { lookingFor: intent, ageMin, ageMax },
    });

    if (!result.ok) {
      setSaving(false);
      setError(result.message);
      return;
    }

    router.replace("/discover");
    router.refresh();
  }

  return (
    <div className="flex flex-1 flex-col gap-5">
      <header className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          {STEPS.map((label, index) => (
            <span
              key={label}
              className={[
                "h-1 flex-1 rounded-full transition-colors",
                index <= step ? "bg-accent" : "bg-line",
              ].join(" ")}
              aria-hidden
            />
          ))}
        </div>
        <div className="flex items-center justify-between">
          <p className="text-muted text-xs font-medium">
            Step {step + 1} of {STEPS.length} · {STEPS[step]}
          </p>
          {step > 0 ? (
            <button
              type="button"
              onClick={() => setStep((value) => Math.max(0, value - 1))}
              className="text-muted flex items-center gap-1 text-xs"
            >
              <ArrowLeft size={13} aria-hidden /> Back
            </button>
          ) : null}
        </div>
      </header>

      <div className="flex flex-1 flex-col gap-4">
        {step === 0 ? (
          <>
            <h1 className="text-xl font-bold">The basics</h1>
            <Input
              label="Name"
              value={name}
              onChange={(event) => setName(event.target.value.slice(0, 40))}
              autoComplete="name"
            />

            <CollegeCombobox
              initial={initialCollege}
              onPick={(picked) => {
                setCollege(picked);
                setCollegeId(picked?.id ?? null);
              }}
            />

            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-muted text-sm font-medium">Year</span>
                <select
                  value={year ?? ""}
                  onChange={(event) => setYear(Number(event.target.value))}
                  className="bg-surface border-line focus:border-accent h-12 rounded-xl border px-3"
                >
                  <option value="" disabled>
                    Pick
                  </option>
                  {[1, 2, 3, 4, 5, 6].map((value) => (
                    <option key={value} value={value}>
                      Year {value}
                    </option>
                  ))}
                </select>
              </label>
              <Input
                label="Branch"
                value={branch}
                onChange={(event) => setBranch(event.target.value.slice(0, 60))}
                placeholder="CSE"
              />
            </div>

            <Input
              label="Height in cm (optional)"
              type="number"
              inputMode="numeric"
              value={height}
              onChange={(event) => setHeight(event.target.value)}
              placeholder="172"
            />

            <label className="flex flex-col gap-1.5">
              <span className="text-muted text-sm font-medium">Bio (optional)</span>
              <textarea
                value={bio}
                onChange={(event) => setBio(event.target.value.slice(0, 240))}
                rows={2}
                placeholder="One line that isn't just your branch and year."
                className="bg-surface border-line focus:border-accent rounded-xl border px-4 py-3 text-base focus:outline-none"
              />
            </label>
          </>
        ) : null}

        {step === 1 ? (
          <>
            <h1 className="text-xl font-bold">Your face</h1>
            <p className="text-muted text-sm">
              One clear photo is enough to start. Add up to six — main photo shows first
              in Discover.
            </p>
            <PhotoUploader
              initial={photos}
              onChange={(next) => setPhotos(next)}
              hint="Your first photo is the one people see while swiping."
            />
          </>
        ) : null}

        {step === 2 ? (
          <>
            <h1 className="text-xl font-bold">Three prompts</h1>
            <p className="text-muted text-sm">
              Short answers beat long bios. Keep each under 160 characters.
            </p>
            {prompts.map((prompt, index) => (
              <div
                key={index}
                className="bg-surface border-line flex flex-col gap-2 rounded-2xl border p-3"
              >
                <select
                  value={prompt.custom ? "__custom" : prompt.question}
                  onChange={(event) => {
                    const value = event.target.value;
                    setPrompts((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index
                          ? {
                              ...item,
                              custom: value === "__custom",
                              question: value === "__custom" ? "" : value,
                            }
                          : item,
                      ),
                    );
                  }}
                  className="bg-raised text-ink rounded-xl px-3 py-2 text-sm"
                >
                  {PROMPT_QUESTIONS.map((question) => (
                    <option key={question} value={question}>
                      {question}
                    </option>
                  ))}
                  <option value="__custom">Something of my own…</option>
                </select>

                {prompt.custom ? (
                  <input
                    value={prompt.question}
                    onChange={(event) =>
                      setPrompts((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, question: event.target.value.slice(0, 80) }
                            : item,
                        ),
                      )
                    }
                    placeholder="Your question"
                    className="bg-raised focus:border-accent rounded-xl border border-transparent px-3 py-2 text-sm focus:outline-none"
                  />
                ) : null}

                <textarea
                  value={prompt.answer}
                  onChange={(event) =>
                    setPrompts((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index
                          ? { ...item, answer: event.target.value.slice(0, 160) }
                          : item,
                      ),
                    )
                  }
                  rows={2}
                  placeholder="Your answer"
                  className="bg-raised focus:border-accent rounded-xl border border-transparent px-3 py-2 text-sm focus:outline-none"
                />
                <span className="text-disabled text-right text-[11px]">
                  {prompt.answer.length}/160
                </span>
              </div>
            ))}
          </>
        ) : null}

        {step === 3 ? (
          <>
            <h1 className="text-xl font-bold">What are you here for?</h1>
            <div className="flex flex-col gap-2">
              {INTENTS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setIntent(option.value)}
                  aria-pressed={intent === option.value}
                  className={[
                    "flex items-start gap-3 rounded-2xl border p-4 text-left transition-colors",
                    intent === option.value
                      ? "border-accent bg-accent/10"
                      : "border-line bg-surface",
                  ].join(" ")}
                >
                  <span
                    className={[
                      "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border",
                      intent === option.value
                        ? "border-accent bg-accent text-canvas"
                        : "border-line",
                    ].join(" ")}
                  >
                    {intent === option.value ? <Check size={12} aria-hidden /> : null}
                  </span>
                  <span className="flex flex-col gap-1">
                    <span className="font-semibold">{option.title}</span>
                    <span className="text-muted text-sm">{option.body}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3 pt-2">
              <Input
                label="Youngest age"
                type="number"
                inputMode="numeric"
                value={ageMin}
                onChange={(event) => setAgeMin(Number(event.target.value))}
              />
              <Input
                label="Oldest age"
                type="number"
                inputMode="numeric"
                value={ageMax}
                onChange={(event) => setAgeMax(Number(event.target.value))}
              />
            </div>
            <p className="text-disabled text-xs">
              We only ever show people 18 and older, in your college or your metro.
            </p>
          </>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 pb-2">
        {step < STEPS.length - 1 ? (
          <Button
            fullWidth
            disabled={!canContinue}
            onClick={() => setStep((value) => value + 1)}
          >
            Continue
          </Button>
        ) : (
          <Button fullWidth loading={saving} disabled={!canContinue} onClick={finish}>
            Finish and start discovering
          </Button>
        )}
        {!canContinue ? (
          <p className="text-disabled text-center text-xs">
            {step === 0
              ? "Add your college, year and branch to continue."
              : step === 1
                ? "Upload at least one photo."
                : step === 2
                  ? "Answer all three prompts."
                  : "Check your age range."}
          </p>
        ) : null}
      </div>
    </div>
  );
}

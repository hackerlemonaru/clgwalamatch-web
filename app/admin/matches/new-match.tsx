"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";

type Person = {
  id: string;
  name: string;
  email: string;
  collegeName: string | null;
  branch: string | null;
  year: number | null;
  gender: string | null;
  status: string;
};

export function NewMatch({ seedId }: { seedId?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(Boolean(seedId));
  const [query, setQuery] = useState("");
  const [branch, setBranch] = useState("");
  const [year, setYear] = useState("");
  const [gender, setGender] = useState("");
  const [verified, setVerified] = useState(false);
  const [activeOnly, setActiveOnly] = useState(true);
  const [results, setResults] = useState<Person[]>([]);
  const [selected, setSelected] = useState<Map<string, Person>>(new Map());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);

  // Seed the person whose row opened the sheet.
  useEffect(() => {
    if (!seedId) return;
    let cancelled = false;
    void fetch(`/api/admin/users?id=${encodeURIComponent(seedId)}`)
      .then((response) => response.json())
      .then((body: { data?: { users: Person[] } }) => {
        if (cancelled) return;
        const seed = body.data?.users.find((person) => person.id === seedId);
        if (seed) setSelected(new Map([[seed.id, seed]]));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [seedId]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      if (branch.trim()) params.set("branch", branch.trim());
      if (year) params.set("year", year);
      if (gender) params.set("gender", gender);
      if (verified) params.set("verified", "1");
      if (activeOnly) params.set("active", "1");
      params.set("exclude", [...selected.keys()].join(","));
      void fetch(`/api/admin/users?${params.toString()}`)
        .then((response) => response.json())
        .then((body: { data?: { users: Person[] } }) =>
          setResults(body.data?.users ?? []),
        )
        .catch(() => setResults([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, query, branch, year, gender, verified, activeOnly, selected]);

  const count = useMemo(() => {
    const n = selected.size;
    return (n * (n - 1)) / 2;
  }, [selected]);

  function toggle(person: Person) {
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(person.id)) next.delete(person.id);
      else next.set(person.id, person);
      return next;
    });
  }

  async function create() {
    if (reason.trim().length < 3) {
      setError("A reason is required.");
      return;
    }
    if (selected.size < 2) {
      setError("Pick at least two people.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_matches",
          userIds: [...selected.keys()],
          reason,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        ok: boolean;
        data?: { created: number; skipped: number };
        message?: string;
      } | null;
      if (!response.ok || !body?.ok) {
        setError(body?.message ?? "Couldn't create those matches.");
        return;
      }
      setSummary(
        `${body.data?.created ?? 0} match${body.data?.created === 1 ? "" : "es"} created` +
          (body.data?.skipped ? `, ${body.data.skipped} already existed` : ""),
      );
      setSelected(new Map());
      setReason("");
      router.refresh();
    } catch {
      setError("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="h-9 rounded-xl bg-[var(--color-accent)] px-4 text-[12px] font-bold text-[var(--color-canvas)]"
      >
        Match anyone with anyone
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-3">
      <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)]">
        <div className="flex items-center justify-between border-b border-[var(--color-line)] px-4 py-3">
          <h2 className="text-[15px] font-bold">Create matches</h2>
          <button type="button" onClick={() => setOpen(false)} aria-label="Close">
            <X size={16} aria-hidden />
          </button>
        </div>

        <div className="flex flex-wrap gap-2 px-4 py-3">
          <label className="flex h-9 min-w-[180px] flex-1 items-center gap-2 rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3">
            <Search size={14} className="text-[var(--color-muted)]" aria-hidden />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search name, email or college"
              className="min-w-0 flex-1 bg-transparent text-[12px] focus:outline-none"
              aria-label="Search people"
            />
          </label>
          <input
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder="Branch"
            className="h-9 w-24 rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-2 text-[12px] focus:outline-none"
          />
          <input
            value={year}
            onChange={(event) =>
              setYear(event.target.value.replace(/\D/g, "").slice(0, 1))
            }
            placeholder="Year"
            className="h-9 w-16 rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-2 text-[12px] focus:outline-none"
          />
          <select
            value={gender}
            onChange={(event) => setGender(event.target.value)}
            aria-label="Gender filter"
            className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-2 text-[12px]"
          >
            <option value="">Any gender</option>
            <option value="woman">Girls</option>
            <option value="man">Boys</option>
            <option value="other">Other</option>
          </select>
          <label className="flex h-9 items-center gap-1.5 rounded-xl border border-[var(--color-line)] px-2 text-[11px]">
            <input
              type="checkbox"
              checked={verified}
              onChange={(event) => setVerified(event.target.checked)}
            />
            18+ verified
          </label>
          <label className="flex h-9 items-center gap-1.5 rounded-xl border border-[var(--color-line)] px-2 text-[11px]">
            <input
              type="checkbox"
              checked={activeOnly}
              onChange={(event) => setActiveOnly(event.target.checked)}
            />
            Active only
          </label>
        </div>

        {selected.size > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-y border-[var(--color-line)] px-4 py-2">
            {[...selected.values()].map((person) => (
              <button
                key={person.id}
                type="button"
                onClick={() => toggle(person)}
                className="rounded-full bg-[var(--color-raised)] px-2.5 py-1 text-[11px]"
              >
                {person.name} ×
              </button>
            ))}
          </div>
        ) : null}

        <ul className="min-h-[120px] flex-1 overflow-y-auto px-2 py-2">
          {results.length === 0 ? (
            <li className="px-3 py-6 text-center text-[12px] text-[var(--color-muted)]">
              No one matches those filters.
            </li>
          ) : (
            results.map((person) => {
              const checked = selected.has(person.id);
              return (
                <li key={person.id}>
                  <label className="flex cursor-pointer items-center gap-3 rounded-xl px-2 py-2 hover:bg-[var(--color-raised)]">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(person)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-semibold">
                        {person.name}{" "}
                        <span className="font-normal text-[var(--color-muted)]">
                          {person.email}
                        </span>
                      </span>
                      <span className="block truncate text-[10.5px] text-[var(--color-muted)]">
                        {[person.collegeName, person.branch, person.year, person.gender]
                          .filter(Boolean)
                          .join(" · ") || "No college on file"}
                      </span>
                    </span>
                    <span className="text-[10px] text-[var(--color-muted)]">
                      {person.status}
                    </span>
                  </label>
                </li>
              );
            })
          )}
        </ul>

        <div className="border-t border-[var(--color-line)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-[var(--color-muted)]">
              {selected.size} selected · {count} pair{count === 1 ? "" : "s"} will be
              created
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="h-9 rounded-xl border border-[var(--color-line)] px-3 text-[12px] font-semibold"
              >
                Close
              </button>
              <button
                type="button"
                disabled={busy || selected.size < 2}
                onClick={() => void create()}
                className="h-9 rounded-xl bg-[var(--color-accent)] px-4 text-[12px] font-bold text-[var(--color-canvas)] disabled:opacity-50"
              >
                {busy ? "Creating…" : "Create matches"}
              </button>
            </div>
          </div>
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value.slice(0, 500))}
            rows={2}
            placeholder="Reason (required, audit log)"
            className="mt-2 w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[12px] focus:outline-none"
          />
          {error ? (
            <p className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>
          ) : null}
          {summary ? (
            <p className="mt-1 text-[11px] text-[var(--color-success)]">{summary}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

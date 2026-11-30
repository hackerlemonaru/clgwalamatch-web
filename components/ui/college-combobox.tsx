"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronsUpDown, Search } from "lucide-react";

type Tuple = [id: number, name: string, city: string, state: string];

let cache: Tuple[] | null = null;
let loading: Promise<Tuple[]> | null = null;

/** One fetch per tab, shared by signup and onboarding. */
function loadColleges(): Promise<Tuple[]> {
  if (cache) return Promise.resolve(cache);
  if (!loading) {
    loading = fetch("/data/colleges.json")
      .then((response) => (response.ok ? (response.json() as Promise<Tuple[]>) : []))
      .then((rows) => {
        cache = Array.isArray(rows) ? rows : [];
        return cache;
      })
      .catch(() => {
        loading = null;
        return [] as Tuple[];
      });
  }
  return loading;
}

export type PickedCollege = { id: number; name: string; city: string; state: string };

/**
 * Fuzzy typeahead over ~70k institutions.
 *
 * Starts at two characters, debounces 150 ms, caps at 8 results, and keeps the
 * whole list out of the HTML: the page ships a few hundred bytes, the JSON is
 * fetched once on first focus and gzipped by the host.
 */
export function CollegeCombobox({
  initial,
  onPick,
  error,
}: {
  initial?: PickedCollege | null;
  onPick: (college: PickedCollege | null) => void;
  error?: string;
}) {
  const listId = useId();
  const [selected, setSelected] = useState<PickedCollege | null>(initial ?? null);
  const [query, setQuery] = useState(initial?.name ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState(initial?.name ?? "");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [ready, setReady] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadColleges().then(() => setReady(true));
  }, []);

  // 150 ms debounce: typing "lovely" is one search, not six.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 150);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    function onOutside(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, []);

  const results = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!ready || needle.length < 2) return [];
    const starts: Tuple[] = [];
    const contains: Tuple[] = [];
    for (const row of cache ?? []) {
      const name = row[1].toLowerCase();
      if (name.startsWith(needle)) starts.push(row);
      else if (name.includes(needle) || row[2].toLowerCase().includes(needle)) {
        contains.push(row);
      }
      if (starts.length >= 8) break;
    }
    return [...starts, ...contains].slice(0, 8);
  }, [debouncedQuery, ready]);

  useEffect(() => {
    setActive(0);
  }, [debouncedQuery]);

  function choose(row: Tuple) {
    const picked = { id: row[0], name: row[1], city: row[2], state: row[3] };
    setSelected(picked);
    setQuery(picked.name);
    setDebouncedQuery(picked.name);
    setOpen(false);
    onPick(picked);
  }

  return (
    <div ref={containerRef} className="relative flex flex-col gap-1.5">
      <label htmlFor={`${listId}-input`} className="text-muted text-sm font-medium">
        College
      </label>

      <div
        className={[
          "bg-surface flex h-12 items-center gap-2 rounded-xl border px-3",
          error ? "border-danger" : "border-line focus-within:border-accent",
        ].join(" ")}
      >
        <Search size={15} className="text-muted shrink-0" aria-hidden />
        <input
          id={`${listId}-input`}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            open && results[active] ? `${listId}-option-${active}` : undefined
          }
          value={query}
          autoComplete="off"
          placeholder="Start typing your college"
          onChange={(event) => {
            setSelected(null);
            onPick(null);
            setQuery(event.target.value.slice(0, 80));
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            void loadColleges().then(() => setReady(true));
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setOpen(true);
              setActive((index) => Math.min(index + 1, Math.max(0, results.length - 1)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => Math.max(0, index - 1));
            } else if (event.key === "Enter") {
              if (open && results[active]) {
                event.preventDefault();
                choose(results[active]!);
              }
            } else if (event.key === "Escape") {
              setOpen(false);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-[15px] focus:outline-none"
          aria-invalid={error ? true : undefined}
        />
        {selected ? (
          <Check size={16} className="text-success shrink-0" aria-hidden />
        ) : (
          <ChevronsUpDown size={15} className="text-disabled shrink-0" aria-hidden />
        )}
      </div>

      {open && query.trim().length >= 2 ? (
        <ul
          id={listId}
          role="listbox"
          className="bg-raised border-line absolute top-[74px] z-30 max-h-[280px] w-full overflow-y-auto rounded-xl border p-1 shadow-2xl"
        >
          {results.length === 0 ? (
            <li className="text-muted px-3 py-2.5 text-[12px]">
              {ready ? "No match. Try a shorter spelling." : "Loading colleges…"}
            </li>
          ) : (
            results.map((row, index) => (
              <li
                key={`${row[0]}-${index}`}
                id={`${listId}-option-${index}`}
                role="option"
                aria-selected={index === active}
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(row);
                }}
                onMouseEnter={() => setActive(index)}
                className={[
                  "cursor-pointer rounded-lg px-3 py-2 text-[13px]",
                  index === active ? "bg-accent/14" : "",
                ].join(" ")}
              >
                <span className="block truncate font-semibold">{row[1]}</span>
                <span className="text-muted block truncate text-[10.5px]">
                  {row[2]}, {row[3]}
                </span>
              </li>
            ))
          )}
        </ul>
      ) : null}

      {/* The hidden fields are what the form actually submits. */}
      <input type="hidden" name="collegeId" value={selected?.id ?? ""} />
      <input type="hidden" name="collegeName" value={selected?.name ?? ""} />
      <input type="hidden" name="collegeCity" value={selected?.city ?? ""} />
      <input type="hidden" name="collegeState" value={selected?.state ?? ""} />

      {error ? (
        <p role="alert" className="text-danger text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

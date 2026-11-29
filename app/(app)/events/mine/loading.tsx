/**
 * My events paints its header and tabs from this skeleton the moment the tab
 * is opened, instead of holding the screen empty for a database round trip.
 */
export default function LoadingMyEvents() {
  return (
    <div
      className="pt-safe flex flex-col gap-4 px-4 pb-4"
      aria-busy="true"
      aria-live="polite"
    >
      <header className="flex items-start gap-2 px-1">
        <span className="bg-raised size-10 shrink-0 animate-pulse rounded-full" />
        <div className="flex-1">
          <span className="bg-raised block h-2.5 w-20 animate-pulse rounded" />
          <span className="bg-raised mt-2 block h-6 w-32 animate-pulse rounded-lg" />
        </div>
        <span className="bg-raised h-10 w-36 animate-pulse rounded-full" />
      </header>
      <span className="bg-surface h-12 animate-pulse rounded-full border border-white/8" />
      <span className="sr-only">Loading your events…</span>
      <ul className="flex flex-col gap-3">
        {[0, 1, 2].map((row) => (
          <li key={row} className="card flex h-[86px] items-center gap-3 p-3">
            <span className="bg-raised size-14 shrink-0 animate-pulse rounded-2xl" />
            <div className="flex-1">
              <span className="bg-raised block h-3 w-2/3 animate-pulse rounded" />
              <span className="bg-raised mt-2 block h-2.5 w-1/3 animate-pulse rounded" />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

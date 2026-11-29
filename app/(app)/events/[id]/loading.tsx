/**
 * Instant paint for an event.
 *
 * The detail screen is force-dynamic (join state must be live), so without a
 * loading boundary the whole route sat blank until the query came back. This
 * renders the poster block and the info rows immediately, so the tap feels
 * instant and the content fills in where it will appear.
 */
export default function LoadingEvent() {
  return (
    <div className="relative flex flex-1 flex-col" aria-busy="true" aria-live="polite">
      <div className="bg-surface relative h-[240px] overflow-hidden px-4">
        <span className="sr-only">Loading event…</span>
      </div>
      <div className="relative -mt-6 flex flex-1 flex-col gap-5 rounded-t-[28px] bg-[var(--color-canvas)] px-4 pt-5 pb-24">
        <div className="flex flex-col gap-2">
          <span className="bg-raised h-6 w-3/4 animate-pulse rounded-lg" />
          <span className="bg-raised h-5 w-1/3 animate-pulse rounded-full" />
        </div>
        <div className="card flex flex-col divide-y divide-white/6">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex items-center gap-3 px-4 py-3">
              <span className="bg-raised size-9 shrink-0 animate-pulse rounded-full" />
              <div className="flex-1">
                <span className="bg-raised block h-2.5 w-16 animate-pulse rounded" />
                <span className="bg-raised mt-1.5 block h-3 w-32 animate-pulse rounded" />
              </div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2">
          {[0, 1, 2, 3].map((line) => (
            <span
              key={line}
              className="bg-raised block h-3 animate-pulse rounded"
              style={{ width: `${92 - line * 9}%` }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

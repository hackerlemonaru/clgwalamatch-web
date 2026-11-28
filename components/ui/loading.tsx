/**
 * Shared skeleton primitives. A soft top-down sheen instead of a flashing
 * pulse: it reads as "loading" without making the screen strobe.
 */
export function Shimmer({ className = "" }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={`relative overflow-hidden rounded-2xl bg-white/6 ${className}`}
    >
      <div
        className="absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/8 to-transparent"
        style={{ animation: "shimmer 1.6s infinite" }}
      />
    </div>
  );
}

export function DeckSkeleton() {
  return (
    <div className="pt-safe flex flex-1 flex-col px-4">
      <div className="flex items-center justify-between py-3">
        <div className="flex flex-col gap-2">
          <Shimmer className="h-3 w-24 rounded-full" />
          <Shimmer className="h-6 w-40 rounded-full" />
        </div>
        <Shimmer className="size-10 rounded-full" />
      </div>
      <Shimmer className="mx-auto aspect-[4/5] w-full max-w-[400px] flex-1 rounded-[28px]" />
      <div className="flex items-center justify-center gap-5 py-6">
        <Shimmer className="size-16 rounded-full" />
        <Shimmer className="size-12 rounded-full" />
        <Shimmer className="size-[68px] rounded-full" />
      </div>
    </div>
  );
}

export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <div className="flex flex-col gap-2 px-1">
        <Shimmer className="h-7 w-32 rounded-full" />
        <Shimmer className="h-3 w-44 rounded-full" />
      </div>
      <div className="flex flex-col gap-2">
        {Array.from({ length: rows }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-1 py-2">
            <Shimmer className="size-14 shrink-0 rounded-2xl" />
            <div className="flex flex-1 flex-col gap-2">
              <Shimmer className="h-4 w-2/3 rounded-full" />
              <Shimmer className="h-3 w-1/2 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FormSkeleton() {
  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <Shimmer className="h-28 w-full rounded-[24px]" />
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="flex flex-col gap-2">
          <Shimmer className="h-3 w-20 rounded-full" />
          <Shimmer className="h-12 w-full rounded-2xl" />
        </div>
      ))}
    </div>
  );
}

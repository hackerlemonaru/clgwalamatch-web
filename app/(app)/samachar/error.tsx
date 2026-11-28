"use client";

export default function SamacharError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="pt-safe flex flex-col items-center gap-3 px-8 text-center">
      <p className="text-[15px] font-bold">The press stopped for a second.</p>
      <p className="text-muted text-[13px]">
        Nothing you posted is lost. Try loading the page again.
      </p>
      <button
        type="button"
        onClick={reset}
        className="accent-gradient text-canvas tap mt-2 flex h-11 items-center rounded-full px-5 text-[13px] font-bold"
      >
        Try again
      </button>
    </div>
  );
}

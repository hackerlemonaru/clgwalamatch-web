import { Shimmer } from "@/components/ui/loading";

/**
 * Thread skeleton. A chat is the most-tapped thing in the app, so it must never
 * show a blank screen while the server reads two tables.
 */
export default function Loading() {
  return (
    <div className="fixed inset-x-0 top-0 bottom-0 z-30 mx-auto flex w-full max-w-[430px] flex-col bg-[var(--color-canvas)]">
      <div
        className="flex items-center gap-2.5 border-b border-white/8 px-3 pb-2.5"
        style={{ paddingTop: "calc(0.75rem + var(--safe-top))" }}
      >
        <Shimmer className="size-9 rounded-full" />
        <Shimmer className="size-10 rounded-full" />
        <div className="flex flex-1 flex-col gap-1.5">
          <Shimmer className="h-3.5 w-28 rounded-full" />
          <Shimmer className="h-2.5 w-40 rounded-full" />
        </div>
        <Shimmer className="size-9 rounded-full" />
      </div>

      <div className="flex flex-1 flex-col gap-3 px-4 py-6">
        <Shimmer className="mx-auto size-16 rounded-full" />
        <Shimmer className="mx-auto h-3 w-40 rounded-full" />
        <div className="mt-4 flex flex-col gap-2">
          <Shimmer className="ml-auto h-10 w-2/5 rounded-[18px]" />
          <Shimmer className="h-10 w-1/2 rounded-[18px]" />
          <Shimmer className="ml-auto h-16 w-3/5 rounded-[18px]" />
          <Shimmer className="h-10 w-1/3 rounded-[18px]" />
        </div>
      </div>

      <div className="flex items-center gap-2 border-t border-white/8 px-3 py-3">
        <Shimmer className="size-10 rounded-full" />
        <Shimmer className="h-10 flex-1 rounded-[22px]" />
        <Shimmer className="size-10 rounded-full" />
      </div>
    </div>
  );
}

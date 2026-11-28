export default function SamacharLoading() {
  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <div className="h-[168px] animate-pulse rounded-2xl bg-[#f5efe0]/85" />
      <div className="h-11 animate-pulse rounded-full bg-white/5" />
      <div className="grid gap-3 sm:grid-cols-2">
        {Array.from({ length: 4 }, (_, index) => (
          <div
            key={index}
            className="h-[132px] animate-pulse rounded-2xl border border-white/6 bg-white/[0.03]"
          />
        ))}
      </div>
    </div>
  );
}

import { BackButton } from "@/components/app/back-button";

export default function LegalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="pt-safe pb-safe flex flex-1 flex-col px-6">
      <div className="py-4">
        {/* Returns to whichever screen linked here — signup, signin or Profile. */}
        <BackButton fallback="/" label="Go back" />
      </div>
      <main className="flex flex-col gap-4 pb-10 text-sm leading-relaxed">
        {children}
      </main>
    </div>
  );
}

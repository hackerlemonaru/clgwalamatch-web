import { ArrowLeft } from "lucide-react";
import Link from "next/link";

export default function LegalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="pt-safe pb-safe flex flex-1 flex-col px-6">
      <div className="py-4">
        <Link
          href="/settings"
          aria-label="Back"
          className="text-muted active:bg-raised -ml-2 inline-flex size-11 items-center justify-center rounded-full"
        >
          <ArrowLeft size={20} strokeWidth={1.5} aria-hidden />
        </Link>
      </div>
      <main className="flex flex-col gap-4 pb-10 text-sm leading-relaxed">
        {children}
      </main>
    </div>
  );
}

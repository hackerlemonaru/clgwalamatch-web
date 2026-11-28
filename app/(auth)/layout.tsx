import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="pt-safe pb-safe flex flex-1 flex-col px-6">
      <div className="py-4">
        <Link
          href="/"
          aria-label="Back to home"
          className="text-muted active:bg-raised -ml-2 inline-flex size-11 items-center justify-center rounded-full"
        >
          <ArrowLeft size={20} strokeWidth={1.5} />
        </Link>
      </div>
      <main className="flex flex-1 flex-col justify-center pb-10">{children}</main>
    </div>
  );
}

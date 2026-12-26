"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export function AppAuthComplete({ token, next }: { token: string; next: string }) {
  const router = useRouter();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function verify() {
      try {
        const response = await fetch("/api/auth/one-time-token/verify", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        });
        if (!response.ok) throw new Error("verify");
        if (cancelled) return;
        router.replace(next);
        router.refresh();
      } catch {
        if (!cancelled) setFailed(true);
      }
    }

    void verify();
    return () => {
      cancelled = true;
    };
  }, [next, router, token]);

  if (failed) {
    return (
      <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">This sign-in link expired</h1>
          <p className="text-muted text-sm leading-relaxed">
            Sign-in links work for 10 minutes and can be used once. Log in again to
            continue.
          </p>
        </div>
        <Link
          href={`/signin?next=${encodeURIComponent(next)}`}
          className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
        >
          Back to log in
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-3 py-6 text-center" role="status">
      <Loader2 size={26} className="text-accent animate-spin" aria-hidden />
      <p className="text-muted text-sm">Signing you in…</p>
    </div>
  );
}

"use client";

import { Check, Loader2, Smartphone } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

/**
 * The browser (Custom Tab) finished Google sign-in, so the session cookie
 * lives in Chrome. This screen turns that session into a single-use one-time
 * token and sends it to the app over the clgwalamatch:// deep link. The app
 * opens /app-auth in its own WebView, exchanges the token for a session cookie
 * there, and the user is signed in inside the app.
 */
export function AppHandoff({ next }: { next: string }) {
  const [deepLink, setDeepLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let openTimer: number | undefined;

    async function prepare() {
      try {
        const response = await fetch("/api/auth/one-time-token/generate", {
          credentials: "include",
          cache: "no-store",
        });
        const payload = (await response.json().catch(() => null)) as {
          token?: string;
        } | null;
        if (!response.ok || !payload?.token) throw new Error("token");
        if (cancelled) return;
        const link = `clgwalamatch://auth?token=${encodeURIComponent(payload.token)}&next=${encodeURIComponent(next)}`;
        setDeepLink(link);
        // Try to hand off by itself; the button below is the fallback when the
        // browser waits for a tap before opening another app.
        openTimer = window.setTimeout(() => {
          if (!cancelled) window.location.href = link;
        }, 350);
      } catch {
        if (!cancelled) setError("We couldn't prepare your app sign-in. Log in again.");
      }
    }

    void prepare();
    return () => {
      cancelled = true;
      if (openTimer) window.clearTimeout(openTimer);
    };
  }, [next]);

  if (error) {
    return (
      <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">One more step</h1>
          <p className="text-muted text-sm leading-relaxed">{error}</p>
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
    <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
      <span className="bg-success/12 text-success grid size-16 place-items-center rounded-full">
        {deepLink ? (
          <Check size={32} strokeWidth={2.4} aria-hidden />
        ) : (
          <Loader2 size={30} className="animate-spin" aria-hidden />
        )}
      </span>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl font-bold">You&apos;re signed in</h1>
        <p className="text-muted text-sm leading-relaxed">
          {deepLink
            ? "Taking you back to the clgwalamatch app. If it doesn't open by itself, tap the button below."
            : "Preparing your app sign-in…"}
        </p>
      </div>

      {deepLink ? (
        <>
          <a
            href={deepLink}
            className="bg-accent text-canvas flex h-12 w-full items-center justify-center gap-2 rounded-full px-6 font-semibold active:scale-[0.99]"
          >
            <Smartphone size={17} aria-hidden />
            Open clgwalamatch
          </a>
          <p className="text-disabled text-[11px] leading-relaxed">
            You can close this browser tab after the app opens.
          </p>
        </>
      ) : null}

      <Link href={next} className="text-muted text-sm underline underline-offset-4">
        Continue in this browser instead
      </Link>
    </div>
  );
}

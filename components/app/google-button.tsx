"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth/client";

/**
 * "Continue with Google" — a secondary path that sits below the rose CTA and
 * never competes with it.
 *
 * White pill, not Google blue: this app is matte charcoal with one accent, and
 * the brand mark is what signals the provider. The G is an inline SVG so there
 * is no image request, no third-party pixel, and nothing to load offline.
 *
 * Only rendered when the server says the provider is configured; if the keys
 * are missing the caller hides it and the layout simply collapses.
 */
const G_PATHS = [
  "M23.52 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47a5.53 5.53 0 0 1-2.4 3.63v3h3.88c2.27-2.09 3.57-5.17 3.57-8.87Z",
  "M12 24c3.24 0 5.95-1.08 7.94-2.91l-3.88-3c-1.08.72-2.45 1.15-4.06 1.15-3.13 0-5.78-2.11-6.73-4.95H1.26v3.09A12 12 0 0 0 12 24Z",
  "M5.27 14.29a7.2 7.2 0 0 1 0-4.58V6.62H1.26a12 12 0 0 0 0 10.76l4.01-3.09Z",
  "M12 4.75c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.26 6.62l4.01 3.09C6.22 6.86 8.87 4.75 12 4.75Z",
];
const G_COLORS = ["#4285F4", "#34A853", "#FBBC05", "#EA4335"];

export function GoogleButton({
  label,
  next,
  onStart,
}: {
  label: string;
  /** Same-origin path to land on after the callback. */
  next: string;
  onStart?: () => void;
}) {
  const [pending, setPending] = useState(false);

  async function go() {
    setPending(true);
    onStart?.();

    // Inside the Android shell the WebView must never start OAuth itself: the
    // Custom Tab has its own cookie jar, so the whole start + callback + token
    // handoff runs there and returns over the clgwalamatch:// deep link.
    const appShell =
      typeof navigator !== "undefined" && /clgwalamatchApp\//i.test(navigator.userAgent);
    if (appShell) {
      window.location.href = `/api/app/google-start?next=${encodeURIComponent(next)}`;
      return;
    }

    try {
      await authClient.signIn.social({ provider: "google", callbackURL: next });
    } catch {
      setPending(false);
    }
    // On success the browser is navigating to Google; leave the spinner up.
  }

  return (
    <button
      type="button"
      onClick={() => void go()}
      disabled={pending}
      aria-label={label}
      aria-busy={pending || undefined}
      className={[
        "inline-flex h-[52px] w-full items-center justify-center gap-3 rounded-full",
        "border border-black/10 bg-white px-5 text-[15px] font-semibold text-[#1f1f1f]",
        "transition-[transform,box-shadow,opacity] duration-150",
        "shadow-[0_1px_2px_rgba(0,0,0,0.18)]",
        "hover:-translate-y-px hover:shadow-[0_8px_24px_rgba(0,0,0,0.35)]",
        "active:scale-[0.98]",
        "focus-visible:ring-accent focus-visible:ring-offset-canvas focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none",
        "disabled:opacity-60 motion-reduce:transition-none motion-reduce:hover:translate-y-0",
      ].join(" ")}
    >
      {pending ? (
        <span
          aria-hidden
          className="size-4 animate-spin rounded-full border-2 border-[#1f1f1f]/70 border-t-transparent"
        />
      ) : (
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          width="19"
          height="19"
          focusable="false"
          className="shrink-0"
        >
          {G_PATHS.map((d, index) => (
            <path key={d} d={d} fill={G_COLORS[index]} />
          ))}
        </svg>
      )}
      {label}
    </button>
  );
}

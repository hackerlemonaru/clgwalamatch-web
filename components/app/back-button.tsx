"use client";

import { ChevronLeft } from "lucide-react";
import { useRouter } from "next/navigation";

/**
 * Back, where you actually came from.
 *
 * The legal pages used a hardcoded `href="/settings"`, so opening Terms from
 * the signup form and tapping back dropped a signed-out visitor straight into
 * the app's profile screen. A static link cannot know the origin; history can.
 *
 * When there is no same-origin history (a shared link opened in a fresh tab)
 * the fallback is used, so the button is never a dead end.
 */
export function BackButton({
  fallback = "/",
  label = "Back",
}: {
  fallback?: string;
  label?: string;
}) {
  const router = useRouter();

  function goBack() {
    let sameOriginReferrer = false;
    try {
      sameOriginReferrer =
        Boolean(document.referrer) &&
        new URL(document.referrer).origin === location.origin;
    } catch {
      sameOriginReferrer = false;
    }

    if (sameOriginReferrer || window.history.length > 1) {
      router.back();
      return;
    }
    router.push(fallback);
  }

  return (
    <button
      type="button"
      onClick={goBack}
      aria-label={label}
      className="text-muted active:bg-raised -ml-2 inline-flex size-11 items-center justify-center rounded-full"
    >
      <ChevronLeft size={20} strokeWidth={1.8} aria-hidden />
    </button>
  );
}

"use client";

/**
 * In-context permission asks.
 *
 * Rules this file exists to enforce:
 *  - nothing is requested on first load; each helper is called from the tap
 *    that needs the capability,
 *  - every prompt is preceded by an in-app line of explanation,
 *  - a denial leaves the app usable and tells the person where to change it.
 *
 * Status can only be read for the Permissions API-supported names, and Safari
 * throws on some of them, so every read is defensive.
 */

export type PermissionName = "geolocation" | "microphone" | "notifications";

export type PermissionState = "granted" | "denied" | "prompt" | "unsupported";

export async function permissionState(name: PermissionName): Promise<PermissionState> {
  if (typeof navigator === "undefined") return "unsupported";

  if (name === "notifications") {
    if (typeof Notification === "undefined") return "unsupported";
    return Notification.permission as PermissionState;
  }

  if (!navigator.permissions?.query) return "unsupported";

  try {
    const status = await navigator.permissions.query({
      name: name as PermissionName as PermissionDescriptor["name"],
    });
    return status.state as PermissionState;
  } catch {
    return "unsupported";
  }
}

export type LocationFix = { lat: number; lng: number; accuracy: number | null };

/**
 * One-shot precise fix. Used at sign-in (the safety beacon) and nowhere else.
 * Resolves null on denial, timeout or an unavailable device — the caller must
 * treat that as "sign-in continues", never as an error to block on.
 */
export function currentLocation(timeoutMs = 8000): Promise<LocationFix | null> {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) =>
        resolve({
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6)),
          accuracy: Number.isFinite(position.coords.accuracy)
            ? Math.round(position.coords.accuracy)
            : null,
        }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    );
  });
}

/** Plain-English "how to change this on my phone" line per platform. */
export function howToChange(name: PermissionName): string {
  const ios =
    typeof navigator !== "undefined" && /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (ios) {
    return name === "notifications"
      ? "iPhone Settings → clgwalamatch → Notifications."
      : "iPhone Settings → clgwalamatch → allow it, then reopen the app.";
  }
  return name === "notifications"
    ? "Chrome → ⋮ → Settings → Site settings → Notifications."
    : "Chrome → tap the padlock in the address bar → Permissions.";
}

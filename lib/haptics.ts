/**
 * Haptics: the smallest possible amount of vibration, in the places a phone
 * user actually expects it.
 *
 * What the platform allows (checked November 2026):
 *  - `navigator.vibrate` works in Chromium on Android (Chrome, Samsung
 *    Internet, WebView) and only after the page has been tapped once.
 *  - iOS Safari has never shipped it, and Firefox removed it in 129. On those,
 *    every call here is a silent no-op, which is why nothing in the UI depends
 *    on it.
 *  - Desktop Chrome exposes the API and returns true while doing nothing, so
 *    feature detection cannot tell us whether a motor exists. We therefore keep
 *    patterns short enough that a false positive costs nothing.
 *
 * Design rules (from Android's haptics guidance and Apple's HIG):
 *  - 10–20 ms for a keypress-like tick; anything longer reads as a buzz.
 *  - Patterns only for *sequences*: success, warning, a match. A single long
 *    pulse for a tap feels broken.
 *  - Never on scroll, on timers, on every keystroke, or in a loop. Restraint is
 *    what makes the ticks mean something.
 *  - Optional: the preference below is off-switchable from Settings.
 *
 * The user's choice lives in localStorage, not the cookie jar, because it is a
 * device preference rather than an account one.
 */

const STORAGE_KEY = "cwm.haptics";

export type HapticName =
  | "tab" // bottom tab change — the lightest possible tick
  | "tap" // primary button / send / open
  | "select" // choosing an emoji, a section, a slider step
  | "like" // a like landing
  | "pass" // a pass
  | "success" // a match, a saved profile
  | "warning" // destructive confirm appears
  | "error"; // a blocked action

/**
 * Patterns in milliseconds. Arrays alternate vibrate/pause.
 * The first six are one short pulse; the last two are sequences, because the
 * event itself is a sequence (yes → pause → firmer yes).
 */
const PATTERNS: Record<HapticName, number | number[]> = {
  tab: 8,
  tap: 12,
  select: 6,
  like: [10, 30, 14],
  pass: 8,
  success: [12, 50, 22],
  warning: [18, 60, 18],
  error: [26, 50, 26],
};

let enabled: boolean | null = null;

function readPreference(): boolean {
  if (typeof window === "undefined") return false;
  if (enabled !== null) return enabled;
  try {
    enabled = window.localStorage.getItem(STORAGE_KEY) !== "off";
  } catch {
    // Private mode with storage blocked: default on, never throw.
    enabled = true;
  }
  return enabled;
}

export function hapticsEnabled(): boolean {
  return readPreference();
}

export function setHapticsEnabled(next: boolean): void {
  enabled = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? "on" : "off");
  } catch {
    // Preference just won't persist; the in-memory value still applies.
  }
  if (!next) {
    // Stop a pattern that is already running.
    navigator.vibrate?.(0);
  }
}

/**
 * Fire one named pattern. Safe to call anywhere: no-ops on the server, on iOS,
 * when the user turned haptics off, and when the tab is hidden (browsers
 * suppress it anyway, but skipping the call avoids waking the motor code).
 */
export function haptic(name: HapticName = "tap"): void {
  if (typeof navigator === "undefined") return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (!readPreference()) return;
  if (typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(PATTERNS[name]);
  } catch {
    // Some WebViews throw on a detached navigator; feedback is optional.
  }
}

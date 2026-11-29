"use client";

import { useEffect, useState } from "react";
import { haptic, hapticsEnabled, setHapticsEnabled } from "@/lib/haptics";
import {
  howToChange,
  permissionState,
  type PermissionName,
  type PermissionState,
} from "@/lib/permissions";

const PERMISSIONS: { name: PermissionName; label: string; why: string }[] = [
  {
    name: "geolocation",
    label: "Location",
    why: "One fix at sign-in, for campus safety. Never for matching, never shown to students.",
  },
  {
    name: "microphone",
    label: "Microphone",
    why: "Voice notes in a chat. Recording only while you hold the mic.",
  },
  {
    name: "notifications",
    label: "Notifications",
    why: "A nudge when a match replies or an event you joined changes.",
  },
];

/** Live permission status + the haptics switch. */
export function SecurityPanel() {
  const [states, setStates] = useState<Record<string, PermissionState>>({});
  const [haptics, setHaptics] = useState(true);

  useEffect(() => {
    setHaptics(hapticsEnabled());
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        PERMISSIONS.map(
          async (item) => [item.name, await permissionState(item.name)] as const,
        ),
      );
      if (!cancelled) setStates(Object.fromEntries(entries));
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const label = (state: PermissionState | undefined) =>
    state === "granted"
      ? "Allowed"
      : state === "denied"
        ? "Blocked"
        : state === "unsupported"
          ? "Not supported here"
          : "Will ask when needed";

  return (
    <>
      <section className="bg-surface flex flex-col gap-3 rounded-3xl border border-white/10 p-4">
        <h2 className="text-sm font-semibold">Permissions</h2>
        <ul className="flex flex-col gap-3">
          {PERMISSIONS.map((item) => (
            <li key={item.name} className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[13px] font-medium">{item.label}</span>
                <span
                  className={
                    states[item.name] === "denied"
                      ? "text-danger text-[11px] font-semibold"
                      : "text-muted text-[11px] font-semibold"
                  }
                >
                  {label(states[item.name])}
                </span>
              </div>
              <span className="text-muted text-[11px] leading-relaxed">{item.why}</span>
              {states[item.name] === "denied" ? (
                <span className="text-disabled text-[11px]">
                  {howToChange(item.name)}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="text-disabled text-[11px]">
          The app never asks for anything on first open. Each prompt appears when you tap
          the thing that needs it.
        </p>
      </section>

      <section className="bg-surface flex items-center justify-between gap-3 rounded-3xl border border-white/10 p-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold">Vibration</h2>
          <p className="text-muted text-[11px] leading-relaxed">
            A short tick on tab changes and likes, a double tick for a match. Android
            only; iPhone does not expose it to web apps.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={haptics}
          aria-label="Vibration"
          onClick={() => {
            const next = !haptics;
            setHaptics(next);
            setHapticsEnabled(next);
            if (next) haptic("success");
          }}
          className={[
            "relative h-7 w-12 shrink-0 rounded-full transition-colors",
            haptics ? "bg-accent" : "bg-raised",
          ].join(" ")}
        >
          <span
            className={[
              "absolute top-0.5 size-6 rounded-full bg-white transition-transform",
              haptics ? "translate-x-[22px]" : "translate-x-0.5",
            ].join(" ")}
          />
        </button>
      </section>
    </>
  );
}

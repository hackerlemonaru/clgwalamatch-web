"use client";

import { AnimatePresence, motion } from "framer-motion";
import { MapPin, X } from "lucide-react";
import { useEffect, useState } from "react";
import { currentLocation, permissionState } from "@/lib/permissions";

/**
 * The sign-in safety beacon.
 *
 * One fix, once per session, and only after the person says yes in an in-app
 * sheet that explains exactly what it is for. "Not now" is a first-class
 * answer: sign-in already happened, the row simply keeps no coordinates, and
 * this component never asks again in that session.
 *
 * Deliberately NOT a tracking component: there is no watcher, no timer, no
 * retry, and no page that reads it back to another student.
 */
const FLAG = "cwm.safety.beacon";

export function SafetyBeacon() {
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let timer: number | undefined;

    const evaluate = async () => {
      try {
        if (sessionStorage.getItem(FLAG)) return;
      } catch {
        // Storage blocked (private mode): asking every load would be worse
        // than skipping the beacon, so skip it.
        return;
      }

      // Never stack a browser prompt on top of a denial.
      const state = await permissionState("geolocation");
      if (state === "denied" || state === "unsupported") {
        try {
          sessionStorage.setItem(FLAG, "skipped");
        } catch {
          // ignore
        }
        return;
      }

      timer = window.setTimeout(() => setAsk(true), 1200);
    };

    void evaluate();
    return () => window.clearTimeout(timer);
  }, []);

  function remember(value: string) {
    try {
      sessionStorage.setItem(FLAG, value);
    } catch {
      // ignore
    }
  }

  async function allow() {
    setBusy(true);
    const fix = await currentLocation();
    remember("done");
    setAsk(false);
    setBusy(false);

    if (!fix) return;

    // Fire and forget: a failed beacon must not interrupt anything.
    void fetch("/api/safety/location-beacon", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fix),
    }).catch(() => undefined);
  }

  function notNow() {
    remember("skipped");
    setAsk(false);
  }

  return (
    <AnimatePresence>
      {ask ? (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 px-4 pb-[calc(1rem+var(--safe-bottom))]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="beacon-title"
        >
          <motion.div
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 16, opacity: 0 }}
            transition={{ type: "spring", stiffness: 420, damping: 34 }}
            className="bg-surface w-full max-w-[400px] rounded-[26px] border border-white/10 p-5"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <span className="bg-raised text-accent flex size-10 items-center justify-center rounded-2xl">
                <MapPin size={18} strokeWidth={1.8} aria-hidden />
              </span>
              <button
                type="button"
                onClick={notNow}
                aria-label="Not now"
                className="text-muted active:bg-raised -mt-1 -mr-1 inline-flex size-9 items-center justify-center rounded-full"
              >
                <X size={16} strokeWidth={1.8} aria-hidden />
              </button>
            </div>

            <h2 id="beacon-title" className="text-base font-bold">
              Save where this sign-in happened?
            </h2>
            <p className="text-muted mt-1.5 text-[13px] leading-relaxed">
              clgwalamatch is 18+ and campus safety first. We save one location with this
              sign-in so the team can act if someone harasses you. It is kept for 90 days,
              never shared with other students, and never used to match you.
            </p>

            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void allow()}
                disabled={busy}
                className="bg-accent text-canvas h-12 rounded-full text-sm font-semibold disabled:opacity-60"
              >
                {busy ? "Saving…" : "Allow location"}
              </button>
              <button
                type="button"
                onClick={notNow}
                className="text-muted h-11 rounded-full text-sm font-medium"
              >
                Not now
              </button>
            </div>
            <p className="text-disabled mt-1 text-center text-[11px]">
              You can sign in and use everything without this.
            </p>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

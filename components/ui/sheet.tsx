"use client";

import { motion } from "framer-motion";
import { useEffect, type ReactNode } from "react";

/**
 * Bottom sheet: tap-outside and Escape to close, safe-area aware.
 *
 * Unmounts immediately when closed (no exit animation) so one sheet can hand
 * over to another — chat options opening Report, for example — without two
 * dialogs hanging on screen at once. Enter still springs.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center">
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
      />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={{ y: 40, opacity: 0.7 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ type: "spring", stiffness: 320, damping: 30 }}
        className="bg-surface relative mx-auto w-full max-w-[430px] rounded-t-[var(--radius-sheet)] px-6 pt-3"
        style={{ paddingBottom: "calc(1.25rem + var(--safe-bottom))" }}
      >
        <div className="bg-line mx-auto mb-4 h-1 w-10 rounded-full" aria-hidden />
        <h2 className="mb-4 text-lg font-bold">{title}</h2>
        {children}
      </motion.div>
    </div>
  );
}

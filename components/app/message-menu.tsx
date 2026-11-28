"use client";

import { motion } from "framer-motion";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type MenuItem = {
  key: string;
  label: string;
  icon: ReactNode;
  tone?: "danger";
  onSelect: () => void;
};

const WIDTH = 216;

/**
 * WhatsApp-style message menu.
 *
 * It opens where the finger was: above the bubble when there is room, below it
 * when there is not, and never off-screen. It scales out of the bubble edge on
 * a spring, which is the detail that makes a web menu feel like a native
 * context menu instead of a dialog.
 *
 * The surface is near-opaque rather than frosted: a translucent menu let the
 * message behind it bleed through the labels and read as a rendering glitch.
 */
export function MessageMenu({
  at,
  items,
  onClose,
}: {
  at: { x: number; y: number };
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ left: number; top: number; above: boolean } | null>(
    null,
  );

  useLayoutEffect(() => {
    const height = ref.current?.offsetHeight ?? items.length * 44 + 14;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const left = Math.min(
      Math.max(at.x - WIDTH / 2, 10),
      Math.max(10, viewportWidth - WIDTH - 10),
    );
    const above = at.y - height - 16 > 8;
    const top = above
      ? at.y - height - 16
      : Math.min(at.y + 16, viewportHeight - height - 10);
    setBox({ left, top, above });
  }, [at.x, at.y, items.length]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50"
      onPointerDown={onClose}
      onContextMenu={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <motion.div
        ref={ref}
        role="menu"
        aria-label="Message actions"
        onPointerDown={(event) => event.stopPropagation()}
        initial={{ opacity: 0, scale: 0.88, y: box?.above ? 10 : -10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 560, damping: 34 }}
        style={{
          left: box?.left ?? at.x - WIDTH / 2,
          top: box?.top ?? at.y,
          width: WIDTH,
          transformOrigin: box?.above ? "bottom center" : "top center",
          visibility: box ? "visible" : "hidden",
        }}
        className="absolute overflow-hidden rounded-[20px] border border-white/12 bg-[#1c1822] p-1.5 shadow-[0_26px_64px_-18px_rgba(0,0,0,0.95)]"
      >
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              item.onSelect();
            }}
            className={[
              "tap flex h-11 w-full items-center gap-2.5 rounded-[14px] px-3 text-left text-[13px] font-semibold",
              item.tone === "danger"
                ? "text-[var(--color-danger)]"
                : "text-[var(--color-ink)]",
            ].join(" ")}
          >
            <span className="grid size-5 shrink-0 place-items-center opacity-80">
              {item.icon}
            </span>
            {item.label}
          </button>
        ))}
      </motion.div>
    </div>
  );
}

/** Message info: what it was, when it went, and when it was read. */
export function MessageInfo({
  open,
  rows,
  onClose,
}: {
  open: boolean;
  rows: { label: string; value: string }[];
  onClose: () => void;
}) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center px-8"
      role="dialog"
      aria-modal="true"
      aria-label="Message info"
    >
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/65 backdrop-blur-[3px]"
      />
      <motion.div
        initial={{ opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ type: "spring", stiffness: 430, damping: 30 }}
        className="glass-strong relative w-full max-w-[300px] rounded-[24px] border border-white/12 p-5"
      >
        <p className="text-[13px] font-extrabold">Message info</p>
        <dl className="mt-3 flex flex-col gap-2">
          {rows.map((row) => (
            <div key={row.label} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted text-[11px] font-semibold">{row.label}</dt>
              <dd className="text-right text-[12px] font-semibold">{row.value}</dd>
            </div>
          ))}
        </dl>
        <button
          type="button"
          onClick={onClose}
          className="tap mt-4 h-10 w-full rounded-full bg-white/8 text-[12.5px] font-bold"
        >
          Close
        </button>
      </motion.div>
    </div>
  );
}

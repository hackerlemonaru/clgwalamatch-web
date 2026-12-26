"use client";

import { motion } from "framer-motion";
import { Check, Loader2, MailCheck, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth/client";

const RESEND_COOLDOWN_S = 30;
const POLL_MS = 4000;

/**
 * The "waiting for the confirmation link" screen after an email/password
 * signup (or an unverified sign-in attempt).
 *
 * It polls the server every few seconds. As soon as the link in the email has
 * been opened, this screen signs the student in with the password they just
 * typed (kept in memory only, never stored) and continues to onboarding. When
 * no password is available it shows a log-in button instead.
 */
export function VerifyEmailWait({
  email,
  password,
  next = "/onboarding",
}: {
  email: string;
  password?: string;
  next?: string;
}) {
  const router = useRouter();
  const [phase, setPhase] = useState<"waiting" | "signingIn" | "needLogin">("waiting");
  const [resendState, setResendState] = useState<"idle" | "sending" | "sent" | "error">(
    "idle",
  );
  const [resendMessage, setResendMessage] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    async function check() {
      try {
        const response = await fetch("/api/auth/verification-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        if (response.ok) {
          const payload = (await response.json().catch(() => null)) as {
            data?: { verified?: boolean };
          } | null;
          if (payload?.data?.verified && !cancelled) {
            if (!password) {
              setPhase("needLogin");
              return;
            }
            setPhase("signingIn");
            const { error } = await authClient.signIn.email({ email, password });
            if (!cancelled) {
              if (!error) {
                router.replace(next);
                router.refresh();
                return;
              }
              setPhase("needLogin");
            }
            return;
          }
        }
      } catch {
        // Keep waiting; the next tick retries.
      }
      if (!cancelled) timer = window.setTimeout(() => void check(), POLL_MS);
    }

    void check();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [email, next, password, router]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(
      () => setCooldown((value) => Math.max(0, value - 1)),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  async function resend() {
    if (cooldown > 0 || resendState === "sending") return;
    setResendState("sending");
    setResendMessage(null);
    const { error } = await authClient.sendVerificationEmail({
      email,
      callbackURL: "/email-verified",
    });
    if (error) {
      setResendState("error");
      setResendMessage("We couldn't send the email just now. Try again in a moment.");
      return;
    }
    setResendState("sent");
    setResendMessage("A new confirmation link is on its way.");
    setCooldown(RESEND_COOLDOWN_S);
  }

  const verified = phase === "needLogin";

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 320, damping: 30 }}
      className="flex flex-col gap-5"
    >
      <header className="flex flex-col items-center gap-3 text-center">
        <div className="relative grid size-20 place-items-center rounded-[26px] border border-white/10 bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_18px_40px_-22px_rgba(0,0,0,0.9)]">
          <MailCheck size={34} strokeWidth={1.6} className="text-accent" aria-hidden />
          {verified ? (
            <span className="bg-accent text-canvas absolute -right-1.5 -bottom-1.5 grid size-7 place-items-center rounded-full">
              <Check size={15} strokeWidth={3} aria-hidden />
            </span>
          ) : null}
        </div>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">
            {verified ? "You're verified" : "Check your inbox"}
          </h1>
          <p className="text-muted text-sm leading-relaxed">
            {verified ? (
              "Your email is confirmed. Log in to continue to your profile."
            ) : (
              <>
                We sent a confirmation link to{" "}
                <span className="text-ink font-semibold">{email}</span>. Open the link to
                finish creating your profile.
              </>
            )}
          </p>
        </div>
      </header>

      {!verified ? (
        <div className="card flex flex-col gap-3 rounded-3xl p-4">
          <div className="flex items-start gap-3">
            <span className="bg-accent/15 text-accent mt-0.5 grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-bold">
              1
            </span>
            <p className="text-ink/85 text-sm">
              Open the link in the email on this phone.
            </p>
          </div>
          <div className="h-px bg-white/6" />
          <div className="flex items-start gap-3">
            <span className="bg-accent/15 text-accent mt-0.5 grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-bold">
              2
            </span>
            <p className="text-ink/85 text-sm">
              Come back here. This screen continues by itself once your email is verified.
            </p>
          </div>
          <p className="text-disabled text-[11px] leading-relaxed">
            The link works for 1 hour. If you don&apos;t see the email, check Spam or
            Promotions. Already had an account? Log in with your existing password.
          </p>
        </div>
      ) : null}

      {phase === "signingIn" ? (
        <p
          className="text-muted flex items-center justify-center gap-2 text-sm"
          role="status"
        >
          <Loader2 size={15} className="animate-spin" aria-hidden />
          Email verified — signing you in…
        </p>
      ) : null}

      {verified ? (
        <Link
          href={`/signin?next=${encodeURIComponent(next)}`}
          className="bg-accent text-canvas flex h-12 items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
        >
          Log in to continue
        </Link>
      ) : (
        <>
          <button
            type="button"
            onClick={() => void resend()}
            disabled={cooldown > 0 || resendState === "sending"}
            className="border-line text-ink active:bg-raised flex h-12 w-full items-center justify-center gap-2 rounded-full border font-medium transition-transform duration-150 active:scale-[0.99] disabled:opacity-50"
          >
            {resendState === "sending" ? (
              <Loader2 size={15} className="animate-spin" aria-hidden />
            ) : (
              <RefreshCw size={15} aria-hidden />
            )}
            {cooldown > 0 ? `Resend email in ${cooldown}s` : "Resend email"}
          </button>
          {resendMessage ? (
            <p
              role="status"
              className={
                resendState === "error"
                  ? "text-danger text-center text-xs"
                  : "text-muted text-center text-xs"
              }
            >
              {resendMessage}
            </p>
          ) : null}
        </>
      )}
    </motion.div>
  );
}

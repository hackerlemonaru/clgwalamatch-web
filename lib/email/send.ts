import { env } from "@/lib/env";

export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
};

/**
 * Sends transactional email through Resend (https://resend.com).
 *
 * RESEND_API_KEY + EMAIL_FROM are required in production. A local dev server
 * without a key skips the network call and logs that it skipped, so signup
 * still works offline; the verification helper logs the link in dev only.
 */
export async function sendEmail(message: OutgoingEmail): Promise<{ delivered: boolean }> {
  const e = env();

  if (!e.RESEND_API_KEY || !e.EMAIL_FROM) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "Email delivery is not configured: set RESEND_API_KEY and EMAIL_FROM.",
      );
    }
    console.info(`[email:dev] skipped "${message.subject}" to ${message.to}`);
    return { delivered: false };
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${e.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: e.EMAIL_FROM,
      to: [message.to],
      subject: message.subject,
      html: message.html,
      text: message.text,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Email send failed (HTTP ${response.status}): ${detail.slice(0, 300)}`,
    );
  }

  return { delivered: true };
}

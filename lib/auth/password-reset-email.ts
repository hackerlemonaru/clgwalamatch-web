import {
  buildPasswordChangedEmail,
  buildPasswordResetEmail,
} from "@/lib/email/templates";
import { sendEmail } from "@/lib/email/send";
import { logger } from "@/lib/observability/logger";

/**
 * Password reset link (one hour, single use). Better Auth builds the URL that
 * verifies the token and forwards to /reset-password?token=…
 */
export async function sendPasswordResetEmail(input: {
  user: { name?: string | null; email: string };
  url: string;
}): Promise<void> {
  const { user, url } = input;
  const { subject, html, text } = buildPasswordResetEmail({
    name: user.name,
    url,
  });

  const result = await sendEmail({
    to: user.email,
    subject,
    html,
    text,
  });

  if (!result.delivered) {
    logger.warn("password_reset_email_not_sent", { reason: "email_not_configured" });
    if (process.env.NODE_ENV !== "production") {
      console.info(`[email:dev] password reset link: ${url}`);
    }
  }
}

/** Security notice sent after a successful password reset. */
export async function sendPasswordChangedEmail(input: {
  user: { name?: string | null; email: string };
}): Promise<void> {
  const { user } = input;
  const { subject, html, text } = buildPasswordChangedEmail({
    name: user.name,
    email: user.email,
  });

  const result = await sendEmail({
    to: user.email,
    subject,
    html,
    text,
  });

  if (!result.delivered) {
    logger.warn("password_changed_email_not_sent", { reason: "email_not_configured" });
  }
}

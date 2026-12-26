import { buildAccountVerificationEmail } from "@/lib/email/templates";
import { sendEmail } from "@/lib/email/send";
import { logger } from "@/lib/observability/logger";

/**
 * The signup confirmation email. Better Auth builds the signed link (one hour)
 * and this turns it into the branded message the student receives.
 */
export async function sendAccountVerificationEmail(input: {
  user: { name?: string | null; email: string };
  url: string;
}): Promise<void> {
  const { user, url } = input;
  const { subject, html, text } = buildAccountVerificationEmail({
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
    logger.warn("verification_email_not_sent", { reason: "email_not_configured" });
    if (process.env.NODE_ENV !== "production") {
      console.info(`[email:dev] verification link: ${url}`);
    }
  }
}

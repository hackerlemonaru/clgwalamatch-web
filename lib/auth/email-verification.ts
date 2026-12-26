import { appOrigin } from "@/lib/env";
import { sendEmail } from "@/lib/email/send";
import { logger } from "@/lib/observability/logger";

function escapeHtml(value: string): string {
  const map: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => map[char] ?? char);
}

/**
 * The signup confirmation email. Better Auth builds the signed link (one hour)
 * and this turns it into the branded message the student receives.
 */
export async function sendAccountVerificationEmail(input: {
  user: { name?: string | null; email: string };
  url: string;
}): Promise<void> {
  const { user, url } = input;
  const firstName = escapeHtml((user.name ?? "").trim().split(/\s+/)[0] || "there");
  const logo = `${appOrigin()}/brand/clgwalamatch-orbit-192.png`;
  const safeUrl = escapeHtml(url);

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Confirm your email</title>
  </head>
  <body style="margin:0;padding:0;background:#141010;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f5efe9;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#141010;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#1f1919;border:1px solid #3a2e2c;border-radius:24px;padding:32px 28px;">
            <tr>
              <td align="center" style="padding-bottom:20px;">
                <img src="${logo}" width="72" height="72" alt="clgwalamatch" style="border-radius:18px;display:block;" />
              </td>
            </tr>
            <tr>
              <td align="center" style="font-size:24px;font-weight:800;letter-spacing:-0.02em;color:#f5efe9;padding-bottom:10px;">
                Confirm your email
              </td>
            </tr>
            <tr>
              <td align="center" style="font-size:15px;line-height:1.55;color:#b0a096;padding-bottom:26px;">
                Hi ${firstName}, tap the button below to finish creating your clgwalamatch profile. This link works for 1 hour.
              </td>
            </tr>
            <tr>
              <td align="center" style="padding-bottom:24px;">
                <a href="${safeUrl}" style="display:inline-block;background:#ff4d6d;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:15px 30px;border-radius:999px;">
                  Verify my email
                </a>
              </td>
            </tr>
            <tr>
              <td align="center" style="font-size:12px;line-height:1.6;color:#7d6d64;padding-bottom:8px;">
                Or paste this link into your browser:
              </td>
            </tr>
            <tr>
              <td align="center" style="font-size:12px;line-height:1.5;color:#b0a096;word-break:break-all;padding-bottom:22px;">
                <a href="${safeUrl}" style="color:#ff8fa3;text-decoration:underline;">${safeUrl}</a>
              </td>
            </tr>
            <tr>
              <td align="center" style="font-size:12px;line-height:1.6;color:#7d6d64;border-top:1px solid #3a2e2c;padding-top:18px;">
                Didn't create an account? You can ignore this email.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = [
    `Hi ${(user.name ?? "").trim().split(/\s+/)[0] || "there"},`,
    "",
    "Confirm your email to finish creating your clgwalamatch profile:",
    url,
    "",
    "This link works for 1 hour.",
    "Didn't create an account? You can ignore this email.",
  ].join("\n");

  const result = await sendEmail({
    to: user.email,
    subject: "Confirm your email · clgwalamatch",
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

import { appOrigin } from "@/lib/env";

/**
 * Branded transactional email templates.
 *
 * Every account email (email confirmation, password reset, password changed)
 * is rendered from one dark, rounded card that matches the app: orbit mark,
 * rose accent, readable on mobile and desktop mail clients. Styles are inline
 * and table-based because Gmail and Outlook strip <style> and flexbox.
 */

export function escapeHtml(value: string): string {
  const map: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => map[char] ?? char);
}

type LayoutInput = {
  title: string;
  preheader: string;
  heading: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  note?: string;
  footnote?: string;
  footerReason: string;
};

function renderLayout(input: LayoutInput): string {
  const site = appOrigin();
  const logo = `${site}/brand/clgwalamatch-orbit-192.png`;
  const cta =
    input.ctaLabel && input.ctaUrl
      ? `<tr>
          <td align="center" style="padding:26px 28px 0;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" bgcolor="#ff4d6d" style="border-radius:999px;">
                  <a href="${escapeHtml(input.ctaUrl)}" target="_blank" style="display:inline-block;padding:15px 32px;font-size:15px;font-weight:800;line-height:1.2;color:#160b0d;text-decoration:none;border-radius:999px;">
                    ${escapeHtml(input.ctaLabel)}
                  </a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td align="center" style="padding:22px 28px 0;font-size:12px;line-height:1.6;color:#8c7c73;">
            Button not working? Copy this link into your browser:
          </td>
        </tr>
        <tr>
          <td align="center" style="padding:6px 28px 0;font-size:12px;line-height:1.5;color:#b9aaa1;word-break:break-all;">
            <a href="${escapeHtml(input.ctaUrl)}" target="_blank" style="color:#ff8fa3;text-decoration:underline;">${escapeHtml(input.ctaUrl)}</a>
          </td>
        </tr>`
      : "";

  const note = input.note
    ? `<tr>
        <td style="padding:22px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#171212;border:1px solid #332827;border-radius:14px;">
            <tr>
              <td style="padding:12px 14px;font-size:12px;line-height:1.6;color:#b9aaa1;">
                ${escapeHtml(input.note)}
              </td>
            </tr>
          </table>
        </td>
      </tr>`
    : "";

  const footnote = input.footnote
    ? `<tr>
        <td align="center" style="padding:20px 28px 0;font-size:12px;line-height:1.6;color:#8c7c73;">
          ${escapeHtml(input.footnote)}
        </td>
      </tr>`
    : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta name="supported-color-schemes" content="dark" />
    <title>${escapeHtml(input.title)}</title>
  </head>
  <body style="margin:0;padding:0;width:100%;background:#110d0d;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f7f1ec;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(input.preheader)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#110d0d;">
      <tr>
        <td align="center" style="padding:36px 16px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:#1c1616;border:1px solid #352a28;border-radius:24px;overflow:hidden;">
            <tr>
              <td align="center" style="padding:30px 28px 0;">
                <img src="${escapeHtml(logo)}" width="64" height="64" alt="clgwalamatch" style="display:inline-block;border-radius:16px;border:1px solid #3a2e2c;" />
                <div style="padding-top:12px;font-size:13px;font-weight:700;letter-spacing:0.18em;text-transform:uppercase;color:#ff8fa3;">
                  clgwalamatch
                </div>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:18px 28px 0;">
                <h1 style="margin:0;font-size:24px;line-height:1.25;font-weight:800;letter-spacing:-0.01em;color:#f7f1ec;">
                  ${escapeHtml(input.heading)}
                </h1>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:12px 28px 0;font-size:15px;line-height:1.6;color:#b9aaa1;">
                ${input.bodyHtml}
              </td>
            </tr>
            ${cta}
            ${note}
            ${footnote}
            <tr>
              <td style="padding:26px 28px 0;">
                <div style="height:1px;background:#352a28;line-height:1px;font-size:1px;">&nbsp;</div>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:18px 28px 28px;font-size:11px;line-height:1.7;color:#7d6d64;">
                ${escapeHtml(input.footerReason)}<br />
                Need help? Write to <a href="mailto:grievance@clgwalamatch.in" style="color:#b9aaa1;text-decoration:underline;">grievance@clgwalamatch.in</a><br />
                <a href="${escapeHtml(site)}" target="_blank" style="color:#ff8fa3;text-decoration:underline;">clgwalamatch.in</a> · made for college campuses in India
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function firstNameOf(name: string | null | undefined): string {
  return (name ?? "").trim().split(/\s+/)[0] || "there";
}

export function buildAccountVerificationEmail(input: {
  name?: string | null;
  url: string;
}): { subject: string; html: string; text: string } {
  const firstName = firstNameOf(input.name);
  const subject = "Confirm your email · clgwalamatch";
  const bodyHtml = `Hi ${escapeHtml(firstName)}, you're almost in. Confirm this email to finish creating your clgwalamatch profile — the place to meet students from your college and your city.`;
  const note = "This link works for 1 hour and can be used once.";
  const footnote = "Didn't create an account? You can ignore this email.";
  const footerReason =
    "You received this because someone signed up for clgwalamatch with this email address.";
  const html = renderLayout({
    title: "Confirm your email",
    preheader:
      "Confirm your email to finish creating your clgwalamatch profile. Link works for 1 hour.",
    heading: "Confirm your email",
    bodyHtml,
    ctaLabel: "Verify my email",
    ctaUrl: input.url,
    note,
    footnote,
    footerReason,
  });
  const text = [
    `Hi ${firstName},`,
    "",
    "Confirm your email to finish creating your clgwalamatch profile:",
    input.url,
    "",
    note,
    footnote,
  ].join("\n");
  return { subject, html, text };
}

export function buildPasswordResetEmail(input: { name?: string | null; url: string }): {
  subject: string;
  html: string;
  text: string;
} {
  const firstName = firstNameOf(input.name);
  const subject = "Reset your password · clgwalamatch";
  const bodyHtml = `Hi ${escapeHtml(firstName)}, we got a request to reset the password for your clgwalamatch account. Tap the button below to choose a new one.`;
  const note =
    "This link works for 1 hour and can be used once. If you didn't ask for this, you can safely ignore this email — your password stays the same.";
  const footnote = "For your safety, never share this link with anyone.";
  const footerReason =
    "You received this because a password reset was requested for your clgwalamatch account.";
  const html = renderLayout({
    title: "Reset your password",
    preheader:
      "Choose a new password for your clgwalamatch account. Link works for 1 hour.",
    heading: "Reset your password",
    bodyHtml,
    ctaLabel: "Choose a new password",
    ctaUrl: input.url,
    note,
    footnote,
    footerReason,
  });
  const text = [
    `Hi ${firstName},`,
    "",
    "We got a request to reset the password for your clgwalamatch account.",
    "Choose a new password here:",
    input.url,
    "",
    note,
    footnote,
  ].join("\n");
  return { subject, html, text };
}

export function buildPasswordChangedEmail(input: {
  name?: string | null;
  email: string;
}): { subject: string; html: string; text: string } {
  const firstName = firstNameOf(input.name);
  const site = appOrigin();
  const subject = "Your password was changed · clgwalamatch";
  const bodyHtml = `Hi ${escapeHtml(firstName)}, the password for <span style="color:#f7f1ec;font-weight:700;">${escapeHtml(input.email)}</span> was just changed on clgwalamatch.`;
  const note =
    "If this was you, nothing else to do. If it wasn't, reset your password right away and write to grievance@clgwalamatch.in.";
  const footnote =
    "All other devices stay signed in until you log out from Settings → Devices.";
  const footerReason =
    "You received this security notice because the password on your clgwalamatch account changed.";
  const html = renderLayout({
    title: "Your password was changed",
    preheader: "The password on your clgwalamatch account was just changed.",
    heading: "Your password was changed",
    bodyHtml,
    ctaLabel: "Open clgwalamatch",
    ctaUrl: `${site}/signin`,
    note,
    footnote,
    footerReason,
  });
  const text = [
    `Hi ${firstName},`,
    "",
    `The password for ${input.email} was just changed on clgwalamatch.`,
    "",
    note,
    footnote,
  ].join("\n");
  return { subject, html, text };
}

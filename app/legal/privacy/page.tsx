import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy" };

const EFFECTIVE = "29 November 2026";

/**
 * Honest, plain-English notice under India's DPDP Act 2023 (and the IT Act
 * SPDI Rules 2011). Two things here are non-negotiable: it says exactly what is
 * collected — including the sign-in location — and it says how to make us stop.
 * This is a notice, not marketing copy; nothing is described as "may" when the
 * code does it every time.
 */
export default function PrivacyPage() {
  return (
    <>
      <h1 className="text-xl font-bold">Privacy &amp; your data</h1>
      <p className="text-muted">
        Short version: we collect what the app needs to work, we do not sell it, and
        deleting your account wipes it.
      </p>

      <div className="bg-surface rounded-2xl border border-white/10 p-4">
        <h2 className="text-base font-semibold">हिंदी में संक्षेप</h2>
        <p className="text-muted text-[13px] leading-relaxed">
          आपकी निजी जानकारी सिर्फ़ ऐप चलाने, मैचिंग और कैंपस सुरक्षा के लिए रखी जाती है — कभी बेची नहीं
          जाती। यह ऐप केवल 18+ के लिए है। आपके साइन-इन का स्थान 90 दिनों तक रखा जाता है (हर समय
          ट्रैक नहीं किया जाता) और यह दूसरे छात्रों को कभी नहीं दिखता। अकाउंट डिलीट करते ही आपका डेटा
          हटा दिया जाता है। मदद के लिए:{" "}
          <a href="mailto:grievance@clgwalamatch.in" className="text-accent underline">
            grievance@clgwalamatch.in
          </a>
          .
        </p>
      </div>

      <h2 className="text-base font-semibold">What we collect</h2>
      <ul className="text-muted list-disc space-y-1 pl-5">
        <li>Name, email and password (the password is stored only as a hash).</li>
        <li>
          Date of birth — private, used only to enforce 18+ and to show your age as a
          number.
        </li>
        <li>College, branch, year, profile answers, prompts, photos and your banner.</li>
        <li>Messages you send in a match or an anonymous chat, including voice notes.</li>
        <li>
          Samachar posts and comments — anonymous on the wall; authorship exists only for
          moderation and is never rendered.
        </li>
        <li>
          <strong>Sign-in location</strong>: one GPS fix taken when you sign in, if you
          allow it, plus your approximate city/country if we can derive it. Kept with the
          sign-in time and a short device description.
        </li>
        <li>
          IP address, stored only as a salted hash (never the raw address), and your
          device user-agent.
        </li>
      </ul>

      <h2 className="text-base font-semibold">Why we collect it</h2>
      <p className="text-muted">
        To run matching and chat, to show events, to moderate abuse, to keep the campus
        safe, and to answer a lawful request from law enforcement. Never for advertising,
        never sold, never shown to other students.
      </p>

      <h2 className="text-base font-semibold">The sign-in log, honestly</h2>
      <p className="text-muted">
        We keep your <strong>last three</strong> sign-ins: time, device, and the location
        fix taken at that moment. It is a security log, not live tracking — there is no
        background location collection, and no screen in this app shows where anyone is
        right now. You can see your own three at Profile → Security. Every owner-level
        view of the log is itself recorded. Rows are deleted 90 days after they are
        written, and immediately when you delete your account.
      </p>

      <h2 className="text-base font-semibold">Where it lives</h2>
      <p className="text-muted">
        Profile and message data in a managed Postgres database (Neon, Singapore region
        today). Photos, banners, posters and voice notes in a private Cloudflare R2
        bucket, served only through this app — never a public bucket URL. Overseas
        processing and storage happen under the transfer rules permitted by the DPDP Act.
      </p>

      <h2 className="text-base font-semibold">How long we keep it</h2>
      <ul className="text-muted list-disc space-y-1 pl-5">
        <li>Account data: until you delete your account.</li>
        <li>
          Messages, photos, banners, posters and voice notes: deleted with the account.
        </li>
        <li>Sign-in log: last three kept, each expires after 90 days.</li>
        <li>
          Samachar posts: kept, but authorship is anonymised when the account is deleted.
        </li>
      </ul>

      <h2 className="text-base font-semibold">Your rights (DPDP Act, 2023)</h2>
      <p className="text-muted">
        Ask for a copy of your data, correct it, or erase it. Correction is in Profile;
        erasure is Profile → Delete my account, which takes effect immediately. You may
        also nominate another person to act for you if you die or become incapacitated —
        write to the grievance address below. Withdrawing consent means deleting your
        account, because the app cannot run without this data.
      </p>

      <h2 className="text-base font-semibold">Law enforcement</h2>
      <p className="text-muted">
        We may disclose sign-in records or messages to police under valid legal process
        (an FIR, a court order or a written requisition). Where the law allows, we tell
        the person concerned. Every owner view of safety data is logged.
      </p>

      <h2 className="text-base font-semibold">Security</h2>
      <p className="text-muted">
        Private storage buckets, hashed IP addresses, hashed passwords, 18+ verification
        on the server, and logged administrative access. If a breach affects you, we
        notify you and the Data Protection Board of India as required.
      </p>

      <h2 className="text-base font-semibold">Children</h2>
      <p className="text-muted">
        This app is for people 18 and older. We do not knowingly process data of anyone
        under 18; an account found to belong to a minor is removed and its data deleted.
      </p>

      <h2 className="text-base font-semibold">Grievance officer</h2>
      <p className="text-muted">
        Write to{" "}
        <a href="mailto:grievance@clgwalamatch.in" className="text-accent underline">
          grievance@clgwalamatch.in
        </a>{" "}
        — we answer within 72 hours. We do not currently meet the thresholds for a
        Significant Data Fiduciary; if we do, a Data Protection Officer will be appointed
        and named here.
      </p>

      <p className="text-disabled text-xs">
        Effective {EFFECTIVE}. We show a notice inside the app before any material change
        to this policy, and the date above changes with it.
      </p>
    </>
  );
}

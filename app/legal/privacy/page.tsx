import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy" };

export default function PrivacyPage() {
  return (
    <>
      <h1 className="text-xl font-bold">Privacy &amp; your data</h1>
      <p className="text-muted">
        Short version: we collect what the app needs to work, we do not sell it, and you
        can delete all of it from Profile.
      </p>

      <h2 className="text-base font-semibold">What we store</h2>
      <p className="text-muted">
        Your name, email, date of birth, college, profile answers and photos. Date of
        birth is private and used only to enforce 18+ and to show your age. Messages exist
        only inside a match.
      </p>

      <h2 className="text-base font-semibold">Where it lives</h2>
      <p className="text-muted">
        Profile data in a managed Postgres database. Photos in a private Cloudflare R2
        bucket, served through this app — never a public bucket URL.
      </p>

      <h2 className="text-base font-semibold">What we never do</h2>
      <p className="text-muted">
        No selling data, no ad networks, no contact upload, no location tracking beyond
        the college and metro you pick.
      </p>

      <h2 className="text-base font-semibold">Deleting your account</h2>
      <p className="text-muted">
        Profile → Delete my account hides you from discovery immediately, removes your
        photos and matches, and soft-deletes the account. Backups rotate out within 14
        days.
      </p>

      <h2 className="text-base font-semibold">Your rights (DPDP Act, 2023)</h2>
      <p className="text-muted">
        You can ask for a copy of your data, correction, or erasure. Write to
        privacy@clgwalamatch.in from the email on your account.
      </p>

      <p className="text-disabled text-xs">
        Children under 18 are not permitted. If we learn an account belongs to a minor, it
        is removed and the data deleted.
      </p>
    </>
  );
}

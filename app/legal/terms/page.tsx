import type { Metadata } from "next";

export const metadata: Metadata = { title: "Terms" };

const EFFECTIVE = "29 November 2026";

/** Plain-English terms. No arbitration clause nobody reads, no liability
 * disclaimer hidden behind a link. */
export default function TermsPage() {
  return (
    <>
      <h1 className="text-xl font-bold">Terms of service</h1>
      <p className="text-muted">
        Short version: be a real person, be 18 or older, be decent, and meet people in
        public.
      </p>

      <h2 className="text-base font-semibold">Who can use this</h2>
      <p className="text-muted">
        Students 18 and older. Age is checked on the server at signup; a false date of
        birth is grounds for removal. One account per person.
      </p>

      <h2 className="text-base font-semibold">Your profile</h2>
      <p className="text-muted">
        Your own recent photos, your own words. No impersonation, no someone else&apos;s
        pictures, no AI faces that are not you. Photos and prompts can be reviewed before
        they appear in Discover.
      </p>

      <h2 className="text-base font-semibold">What gets you removed</h2>
      <ul className="text-muted list-disc space-y-1 pl-5">
        <li>
          Harassment, threats, hate speech, or sharing someone&apos;s private information.
        </li>
        <li>Unsolicited sexual content, or pressure after a no.</li>
        <li>
          Soliciting, selling, advertising, betting, crypto or &quot;check my link&quot;.
        </li>
        <li>Anyone under 18, or an account pretending to be a student.</li>
      </ul>
      <p className="text-muted">
        Harassment is an immediate ban, not a warning queue. Reports are read by a human.
      </p>

      <h2 className="text-base font-semibold">Matching</h2>
      <p className="text-muted">
        A like is not a promise. Matches depend on both people, and nobody is guaranteed
        attention, replies or a date. You can unmatch or block at any time, and the other
        person is not told.
      </p>

      <h2 className="text-base font-semibold">Meeting people</h2>
      <p className="text-muted">
        We do not run background checks and we are not present when you meet. Meet in a
        public place on campus, tell a friend where you are going, and leave if something
        feels off. To the extent the law allows, we are not liable for what happens at an
        offline meeting between two adults.
      </p>

      <h2 className="text-base font-semibold">Your content</h2>
      <p className="text-muted">
        You keep ownership of what you post. You give us permission to store it and show
        it inside this app to the people it is meant for. Deleting your account ends that
        permission; Samachar posts stay on the wall with no link to you.
      </p>

      <h2 className="text-base font-semibold">Samachar</h2>
      <p className="text-muted">
        The campus newspaper is anonymous by design. Posting something defamatory about a
        named person, or using anonymity to harass, is a ban. Authorship is visible only
        to the operator for moderation and to law enforcement under valid process.
      </p>

      <h2 className="text-base font-semibold">Ending it</h2>
      <p className="text-muted">
        You can delete your account at any time from Profile. We can suspend or remove an
        account that breaks these terms, and we will tell you why unless doing so would
        expose someone else.
      </p>

      <h2 className="text-base font-semibold">Law</h2>
      <p className="text-muted">
        These terms are governed by Indian law. Disputes go to the courts where the
        operator is based. Questions:{" "}
        <a href="mailto:support@clgwalamatch.app" className="text-accent underline">
          support@clgwalamatch.app
        </a>
        .
      </p>

      <p className="text-disabled text-xs">
        Effective {EFFECTIVE}. Material changes are announced inside the app before they
        take effect.
      </p>
    </>
  );
}

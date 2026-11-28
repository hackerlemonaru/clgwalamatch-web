import type { Metadata } from "next";

export const metadata: Metadata = { title: "Community guidelines" };

export default function GuidelinesPage() {
  return (
    <>
      <h1 className="text-xl font-bold">Community guidelines</h1>
      <p className="text-muted">
        clgwalamatch is for students 18 and older. These rules are enforced by a human,
        not a queue that never moves.
      </p>

      <h2 className="text-base font-semibold">Be a person, not a sales pitch</h2>
      <p className="text-muted">
        No advertising, coaching classes, betting, crypto, or &quot;check my link&quot;.
        Accounts that sell are removed.
      </p>

      <h2 className="text-base font-semibold">Consent is not optional</h2>
      <p className="text-muted">
        No unsolicited explicit photos, no pressure, no &quot;just one pic&quot;. Sending
        sexual content to someone who did not ask is a report reason, not a joke.
      </p>

      <h2 className="text-base font-semibold">Only your own face</h2>
      <p className="text-muted">
        Photos of you, current, unedited by AI filters that change who you are.
        Impersonation and catfishing get an immediate ban.
      </p>

      <h2 className="text-base font-semibold">No one under 18</h2>
      <p className="text-muted">
        Age is checked on the server at signup. If you believe an account belongs to a
        minor, report it — that report is reviewed first.
      </p>

      <h2 className="text-base font-semibold">Blocking works instantly</h2>
      <p className="text-muted">
        Block from any profile, match or chat. You both disappear from each other, and the
        conversation is deleted. You never need to explain yourself.
      </p>

      <h2 className="text-base font-semibold">What happens after a report</h2>
      <p className="text-muted">
        Reports land in a queue with the reason and any details you add. Serious reports
        (minors, threats, non-consensual images) are handled first. We may remove a photo,
        restrict an account, or ban it.
      </p>

      <p className="text-disabled text-xs">
        This is a living document. The latest version always lives at
        clgwalamatch.in/legal/guidelines.
      </p>
    </>
  );
}

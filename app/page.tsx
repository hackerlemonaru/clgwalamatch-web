import Link from "next/link";
import { Wordmark } from "@/components/ui/wordmark";

export default function LandingPage() {
  return (
    <main className="pt-safe pb-safe flex flex-1 flex-col px-6">
      <header className="flex items-center justify-between py-4">
        <Wordmark />
        <Link
          href="/signin"
          className="text-muted hover:text-ink text-sm underline-offset-4 hover:underline"
        >
          Log in
        </Link>
      </header>

      <section className="flex flex-1 flex-col justify-center gap-6 py-10">
        <p className="text-accent text-sm font-semibold tracking-wide uppercase">
          18+ · college students only
        </p>
        <h1 className="text-2xl font-bold text-balance">
          Your campus is one swipe away.
        </h1>
        <p className="text-muted text-base">
          Meet students from your college and your city — for dating, for friends, or for
          that hackathon teammate you keep missing. One honest intro beats a thousand
          matches that go nowhere.
        </p>

        <ul className="text-muted flex flex-col gap-3 text-sm">
          <li className="flex gap-3">
            <span aria-hidden className="text-accent">
              01
            </span>
            Pick your college. We keep it to your campus and your metro.
          </li>
          <li className="flex gap-3">
            <span aria-hidden className="text-accent">
              02
            </span>
            Send a First Note instead of a blank like. Say something real.
          </li>
          <li className="flex gap-3">
            <span aria-hidden className="text-accent">
              03
            </span>
            Match, chat, meet. Block and report live everywhere, always free.
          </li>
        </ul>
      </section>

      <div className="flex flex-col gap-3 pb-6">
        <Link
          href="/signup"
          className="bg-accent text-canvas flex h-12 items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
        >
          Create my profile
        </Link>
        <p className="text-disabled text-center text-xs">
          By continuing you confirm you are 18 or older.
        </p>
      </div>
    </main>
  );
}

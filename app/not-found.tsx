import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 px-8 text-center">
      <p className="text-accent text-sm font-semibold">404</p>
      <h1 className="text-lg font-semibold">This page doesn&apos;t exist</h1>
      <p className="text-muted max-w-[30ch] text-sm">
        Maybe it moved, maybe it never was. Either way, here&apos;s the way back.
      </p>
      <Link
        href="/"
        className="text-accent mt-2 text-sm font-semibold underline-offset-4 hover:underline"
      >
        Go home
      </Link>
    </div>
  );
}

import type { Metadata } from "next";
import { AuthMark } from "@/components/ui/auth-mark";
import { AppAuthComplete } from "./app-auth-client";

export const metadata: Metadata = { title: "Signing you in" };
export const dynamic = "force-dynamic";

function safeNext(raw: string | undefined): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/discover";
}

/**
 * Opened inside the Android app WebView from the clgwalamatch://auth deep link
 * (MainActivity turns that into /app-auth?token=…&next=…). The client swaps the
 * one-time token for a real session cookie in this WebView's cookie jar and
 * then continues to `next`.
 */
export default async function AppAuthPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; next?: string }>;
}) {
  const params = await searchParams;
  const token =
    typeof params.token === "string" && params.token.length <= 512 ? params.token : "";
  const next = safeNext(params.next);

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      {token ? (
        <AppAuthComplete token={token} next={next} />
      ) : (
        <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
          <h1 className="text-xl font-bold">Open the app again</h1>
          <p className="text-muted text-sm leading-relaxed">
            This sign-in link is incomplete. Go back to clgwalamatch and try again.
          </p>
          <a
            href="/signin"
            className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
          >
            Go to log in
          </a>
        </div>
      )}
    </div>
  );
}

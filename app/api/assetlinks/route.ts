import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Digital Asset Links for the Android shell.
 *
 * Chrome only hands a verified https link on our own domain to the installed
 * app. That verification is this file: the package name plus the SHA-256 of the
 * certificate the APK was signed with. It is served from
 * `/.well-known/assetlinks.json` (a rewrite in next.config.ts) because a folder
 * whose name starts with a dot is not a route segment Next will expose.
 *
 * The fingerprints live in the environment, not in the repository: they change
 * with the signing key and must never be guessed. With
 * ANDROID_SHA256_FINGERPRINTS unset the array is empty, which is honest — the
 * link simply stays unverified rather than claiming an identity we cannot prove.
 */
export async function GET() {
  const fingerprints = (process.env.ANDROID_SHA256_FINGERPRINTS ?? "")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    // A well-formed colon-separated SHA-256, e.g. AB:CD:... (32 bytes = 95 chars)
    .filter((value) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));

  const body =
    fingerprints.length === 0
      ? []
      : [
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
              namespace: "android_app",
              package_name: process.env.ANDROID_PACKAGE_NAME ?? "in.clgwalamatch.app",
              sha256_cert_fingerprints: fingerprints,
            },
          },
        ];

  return NextResponse.json(body, {
    headers: {
      // Verifiers fetch this repeatedly; a day of caching is fine and keeps it
      // off the function bill.
      "Cache-Control": "public, max-age=86400",
    },
  });
}

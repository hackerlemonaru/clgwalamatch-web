import type { NextConfig } from "next";

const appOrigin = process.env.APP_ORIGIN;

/**
 * Server Actions are same-origin only. Production trusts exactly APP_ORIGIN;
 * development also trusts both loopback spellings, because the local preview
 * panel uses 127.0.0.1 while APP_ORIGIN says localhost.
 */
function allowedOrigins(): string[] | undefined {
  const hosts = new Set<string>();
  if (appOrigin) {
    try {
      hosts.add(new URL(appOrigin).host);
    } catch {
      // Ignore a malformed APP_ORIGIN here; env.ts reports it clearly.
    }
  }
  if (process.env.NODE_ENV !== "production") {
    hosts.add("localhost:3100");
    hosts.add("127.0.0.1:3100");
  }
  return hosts.size > 0 ? [...hosts] : undefined;
}

const nextConfig: NextConfig = {
  // Build a self-contained server for the NOVA laptop staging deployment when
  // explicitly requested. Normal Vercel/local builds keep the default output.
  ...(process.env.NEXT_STANDALONE === "1" ? { output: "standalone" as const } : {}),
  reactStrictMode: true,
  poweredByHeader: false,
  /**
   * Next 15 renders a floating "N" badge over the app in development. It is
   * not part of the product and it sat on top of the tab bar.
   */
  devIndicators: false,
  experimental: {
    /**
     * Tab navigation is the whole app. Next 15 changed the client router cache
     * for dynamic pages to 0 seconds, so every tap re-ran the session read and
     * every query before painting — the 3-4 second taps.
     *
     * Two minutes keeps a tab instant when a thumb bounces between Discover,
     * Matches and Chat, which is the actual usage pattern; every server action
     * that changes a list calls revalidatePath() for the paths it touches, so
     * a like, a message or a new event still lands immediately.
     */
    staleTimes: { dynamic: 120, static: 300 },
    // Tree-shake the two icon/animation barrels instead of shipping all of them.
    optimizePackageImports: ["lucide-react", "framer-motion"],
    serverActions: {
      allowedOrigins: allowedOrigins(),
      // Photo upload is the biggest body we accept: 8 MB + multipart overhead.
      bodySizeLimit: "9mb",
    },
  },
  images: {
    // Uploads are already served at display size and immutable; let the browser
    // cache them for a year instead of paying for re-optimisation.
    minimumCacheTTL: 31536000,
  },
  async rewrites() {
    /**
     * Android App Links verification fetches a fixed path. A directory whose
     * name starts with a dot is not a route segment Next will serve, so the
     * handler lives at /api/assetlinks and the well-known path forwards to it.
     */
    return [
      {
        source: "/.well-known/assetlinks.json",
        destination: "/api/assetlinks",
      },
    ];
  },
  async headers() {
    const https = appOrigin?.startsWith("https://") ?? false;

    /**
     * The app-wide CSP. `/api/media` already pins its own far stricter one.
     *
     * `unsafe-inline` on scripts is not laziness: Next inlines its bootstrap
     * and RSC payload scripts, and a nonce would mean threading one through
     * every render. It is still a large win over no policy at all — the
     * directives that stop exfiltration (`connect-src`, `img-src`, `form-
     * action`, `object-src`, `base-uri`) are tight, so injected markup has
     * nowhere to send what it steals.
     *
     * Development carries Report-Only plus the HMR websocket, so a policy
     * mistake shows up as a console report instead of a broken preview.
     */
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      // Calls run on LiveKit Cloud: the browser opens a websocket to the
      // project host, and the SDK exchanges a few https requests with it.
      process.env.NODE_ENV === "production"
        ? "connect-src 'self' https://*.livekit.cloud wss://*.livekit.cloud"
        : "connect-src 'self' ws: wss: http://localhost:* http://127.0.0.1:* https://*.livekit.cloud wss://*.livekit.cloud",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "manifest-src 'self'",
    ].join("; ");

    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // `microphone=()` denied the mic to our own page, so every voice
          // note died with NotAllowedError even after the user allowed it in
          // the browser prompt. Voice notes and photo capture are the app.
          // `geolocation=()` blocked the sign-in safety beacon outright: the
          // browser refused before the permission prompt. The app asks for a
          // fix exactly once, at sign-in (lib/permissions), and never again.
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(self), geolocation=(self), payment=()",
          },
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          { key: "X-DNS-Prefetch-Control", value: "off" },
          {
            key: "Content-Security-Policy-Report-Only",
            value: csp,
          },
          // Only meaningful over https: sending it on a plain-http origin would
          // lock the developer's own localhost out of http forever.
          ...(https
            ? [
                {
                  key: "Strict-Transport-Security",
                  value: "max-age=31536000; includeSubDomains",
                },
              ]
            : []),
        ],
      },
      {
        // Bucket keys and signed URLs must never sit in a shared cache.
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      {
        // The admin console must never be indexed or cached anywhere.
        source: "/admin/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
      {
        source: "/admin",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
    ];
  },
};

export default nextConfig;

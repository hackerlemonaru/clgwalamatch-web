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
  async headers() {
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
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(self), geolocation=(), payment=()",
          },
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          { key: "X-DNS-Prefetch-Control", value: "off" },
        ],
      },
      {
        // Bucket keys and signed URLs must never sit in a shared cache.
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
    ];
  },
};

export default nextConfig;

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
  allowedDevOrigins: ["localhost", "127.0.0.1"],
  experimental: {
    serverActions: {
      allowedOrigins: allowedOrigins(),
    },
  },
};

export default nextConfig;

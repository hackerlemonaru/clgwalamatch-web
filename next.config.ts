import type { NextConfig } from "next";

const appOrigin = process.env.APP_ORIGIN;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Server Actions are same-origin only; APP_ORIGIN is the single source of truth.
  experimental: {
    serverActions: {
      allowedOrigins: appOrigin ? [new URL(appOrigin).host] : undefined,
    },
  },
};

export default nextConfig;

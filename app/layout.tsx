import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

/**
 * Self-hosted variable font: one 24 KB file, no third-party request at runtime,
 * and no network dependency at build time. Manrope is geometric, slightly
 * condensed, and reads well at 11px labels and 34px headings alike.
 */
const manrope = localFont({
  src: "./fonts/manrope.woff2",
  display: "swap",
  weight: "400 800",
  variable: "--font-manrope",
  preload: true,
  fallback: ["ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "Roboto"],
});

export const metadata: Metadata = {
  title: {
    default: "clgwalamatch — your campus, one swipe away",
    template: "%s · clgwalamatch",
  },
  description:
    "Match with students around your college. Find teammates for hackathons and events. 18+ only. Made in India, for the phone in your hand.",
  applicationName: "clgwalamatch",
  appleWebApp: {
    capable: true,
    title: "clgwalamatch",
    statusBarStyle: "black-translucent",
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
  themeColor: "#141010",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={manrope.variable}>
      <body>
        {/* Phone width below lg; the app shell owns the desktop grid from there. */}
        <div className="relative mx-auto flex min-h-dvh w-full max-w-[430px] flex-col lg:max-w-none">
          {children}
        </div>
      </body>
    </html>
  );
}

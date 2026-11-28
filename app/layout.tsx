import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "clgwalamatch — your campus, one swipe away",
    template: "%s · clgwalamatch",
  },
  description:
    "Match with students around your college. 18+ only. Made in India, for the phone in your hand.",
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
  themeColor: "#121417",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {/* One centered shell everywhere: phone width on desktop, nothing bespoke. */}
        <div className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col">
          {children}
        </div>
      </body>
    </html>
  );
}

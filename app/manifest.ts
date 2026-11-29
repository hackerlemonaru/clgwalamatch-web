import type { MetadataRoute } from "next";

/**
 * Installed-app identity. The orbit mark is the brand: charcoal ground, cream
 * "cm" with the rose planet. `maskable` is a separately drawn tile with the
 * mark inside the safe circle, because Android crops "any" icons to its own
 * shape and would clip the orbit arc.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "clgwalamatch",
    short_name: "clgwalamatch",
    description:
      "Match with students around your college. 18+ only. Made in India, for the phone in your hand.",
    start_url: "/discover",
    display: "standalone",
    background_color: "#121417",
    theme_color: "#121417",
    orientation: "portrait",
    icons: [
      {
        src: "/brand/clgwalamatch-orbit-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/brand/clgwalamatch-orbit-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/brand/clgwalamatch-orbit-maskable.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
  };
}

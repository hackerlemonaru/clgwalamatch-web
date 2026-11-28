import type { MetadataRoute } from "next";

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
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
    ],
  };
}

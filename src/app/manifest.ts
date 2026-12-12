import type { MetadataRoute } from "next";

import { tripPlannerSeoForRegion } from "@/features/landing/seo";
import { getServerProviderConfig } from "@/platform/config/server";

export default function manifest(): MetadataRoute.Manifest {
  const seo = tripPlannerSeoForRegion(getServerProviderConfig().appRegion);

  return {
    background_color: "#f9f7f4",
    description: seo.description,
    display: "standalone",
    icons: [
      { sizes: "192x192", src: "/app-icon-192.png", type: "image/png" },
      { sizes: "512x512", src: "/app-icon-512.png", type: "image/png" },
    ],
    name: seo.title,
    short_name: seo.name,
    start_url: "/",
    theme_color: "#15233c",
  };
}

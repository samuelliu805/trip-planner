import { ImageResponse } from "next/og";

import { tripPlannerLogoDescriptor } from "@/features/landing/brand";
import { BrandArtwork } from "@/features/landing/brand-logo";

export const alt = "ThereWeGo 行至 · Collaborative trip planner · therewego.world";
export const size = { height: 630, width: 1200 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    <div
      style={{
        alignItems: "center",
        background: "#f9f7f4",
        color: "#0f172a",
        display: "flex",
        height: "100%",
        justifyContent: "center",
        width: "100%",
      }}
    >
      <BrandArtwork primary width={980} />
      <span style={{ fontSize: 26.6, left: 455, position: "absolute", top: 342 }}>
        {tripPlannerLogoDescriptor}
      </span>
    </div>,
    size,
  );
}

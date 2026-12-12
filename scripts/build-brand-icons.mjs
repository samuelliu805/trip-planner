import { writeFile } from "node:fs/promises";
import sharp from "sharp";

import { arrow, trail, waypoint } from "../src/features/landing/brand-mark.ts";

function icon(favicon) {
  // Give the favicon extra stroke weight at tab sizes. Home screens apply their own mask.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300">
  <rect width="300" height="300" rx="${favicon ? 52 : 0}" fill="#15233c"/>
  <g transform="translate(30 70)" fill="none" stroke="${favicon ? "#f9f7f4" : "#0284c7"}" stroke-linecap="round" stroke-linejoin="round">
    <path d="${trail}" stroke-width="${favicon ? 14 : 10.5}"/>
    <path d="${arrow}" stroke-width="${favicon ? 12 : 8.5}"/>
    <circle cx="${waypoint.cx}" cy="${waypoint.cy}" r="${favicon ? 14 : waypoint.r}" fill="${waypoint.fill}" stroke="none"/>
  </g>
</svg>
`;
}

await writeFile("src/app/icon.svg", icon(true));
for (const size of [180, 192, 512]) {
  await sharp(Buffer.from(icon(false)), { density: 288 })
    .resize(size)
    .png()
    .toFile(size === 180 ? "public/apple-touch-icon.png" : `public/app-icon-${size}.png`);
}

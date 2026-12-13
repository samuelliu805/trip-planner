import { tripPlannerWordmark } from "./brand";
import { arrow, trail, waypoint } from "./brand-mark";

// Outlined lettering keeps the bilingual lockup intact even in social card
// renderers and exported itineraries with no Chinese fonts installed.
const letterE =
  "M34 22H10Q11 31 18 31Q23 31 25 27H34Q31 38 18 38Q0 38 0 19Q0 0 17 0Q35 0 34 22ZM10 15H24Q24 7 17 7Q11 7 10 15Z";

// ImageResponse requires native SVG children, so return paths directly.
function trailPaths(inverse: boolean) {
  return (
    <g>
      <g
        fill="none"
        stroke={inverse ? "#f9f7f4" : "#15233c"}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={trail} strokeWidth="10.5" />
        <path d={arrow} strokeWidth="8.5" />
      </g>
      <circle {...waypoint} />
    </g>
  );
}

export function BrandMark() {
  return (
    <svg aria-hidden="true" width="48" height="32" viewBox="-12 -8 264 176">
      {trailPaths(false)}
    </svg>
  );
}

export function BrandArtwork({
  width,
  inverse = false,
  primary = false,
}: {
  width: number;
  inverse?: boolean;
  primary?: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={(width * 160) / 784}
      viewBox={primary ? "0 0 784 160" : "-32 -7 848 174"}
      xmlns="http://www.w3.org/2000/svg"
    >
      <g transform={primary ? undefined : "translate(0 8) scale(0.9)"}>{trailPaths(inverse)}</g>
      <g
        fill={inverse ? "#f9f7f4" : "#0f172a"}
        fillRule="evenodd"
        transform={primary ? "translate(0 0)" : "translate(0 18)"}
      >
        <path d="M276 38H315V46H301V88H290V46H276Z M320 35H330V54Q333 49 340 49Q352 49 352 63V88H342V65Q342 57 337 57Q330 57 330 66V88H320Z" />
        <path d={letterE} transform="translate(358 50)" />
        <path d="M398 51H407V57Q410 49 418 50V60Q408 59 408 69V88H398Z" />
        <path d={letterE} transform="translate(421 50)" />
        <path d="M457 38H468L476 75L485 38H494L503 75L510 38H520L508 88H498L489 53L481 88H470Z" />
        <path d={letterE} transform="translate(521 50)" />
        <path d="M602 53H592Q590 45 581 45Q569 45 569 63Q569 80 582 80Q589 80 592 77V69H581V61H602V82Q595 89 581 89Q558 89 558 63Q558 37 581 37Q599 37 602 53Z M608 69Q608 50 626 50Q644 50 644 69Q644 88 626 88Q608 88 608 69ZM618 69Q618 81 626 81Q634 81 634 69Q634 57 626 57Q618 57 618 69Z" />
        <path d="M662 47Q672 41 677 32L684 35Q678 46 666 53Z M662 66Q673 57 679 46L686 49L680 59V93H672V67L666 72Z M688 36H719V43H688Z M686 54H721V62H712V85Q712 93 696 92L694 84H703V62H686Z" />
        <path d="M727 35H779V42H750L740 53L764 52L758 46L765 43Q774 50 780 58L773 62L769 58L730 61L728 54Q735 50 740 42H727Z M749 61H757V68H775V75H757V83H781V91H725V83H749V75H730V68H749Z" />
      </g>
    </svg>
  );
}

export function BrandLogo({ inverse, width = 196 }: { inverse?: boolean; width?: number }) {
  return (
    <>
      <BrandArtwork width={width} inverse={inverse} />
      <span className="sr-only">{tripPlannerWordmark}</span>
    </>
  );
}

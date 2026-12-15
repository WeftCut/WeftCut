// Unlink glyph: horizontal chain halves on the exact geometry of lucide's
// `Link2` and `Link2Off`, parted at the centre with top/bottom break ticks so
// the three link buttons share one orientation and stay crisp at 16 px.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Horizontal open chain pair with centre break ticks, matched to `Link2`.
 */
export const UnlinkIcon = ({ size = 24, ...rest }: GlyphProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...rest}
  >
    <path d="M8.5 17 H7 A5 5 0 0 1 7 7 h1.5" />
    <path d="M15.5 7 h1.5 a5 5 0 1 1 0 10 h-1.5" />
    <path d="M12 4 v3" />
    <path d="M12 17 v3" />
  </svg>
);

UnlinkIcon.displayName = "UnlinkIcon";

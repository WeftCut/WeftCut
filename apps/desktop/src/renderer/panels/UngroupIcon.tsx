// Ungroup glyph: two staggered clip bars separating outward, paired against
// lucide's corner-bracketed `Group` icon beside it.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Two separated timeline clip blocks with subtle outward release ticks.
 */
export const UngroupIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    <rect x="3.5" y="5.5" width="10" height="4.5" rx="1.2" />
    <rect x="10.5" y="14" width="10" height="4.5" rx="1.2" />
    <path d="M17 6 l2-2" />
    <path d="M7 18 l-2 2" />
  </svg>
);

UngroupIcon.displayName = "UngroupIcon";

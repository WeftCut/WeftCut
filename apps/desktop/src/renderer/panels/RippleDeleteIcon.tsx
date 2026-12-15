// Ripple-delete glyph: two outer clip boundaries with bold inward arrows
// pulling the timeline closed across the deleted gap.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Two outer clip edges with inward arrows closing the centre gap.
 */
export const RippleDeleteIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    <path d="M3 5.5 V18.5" />
    <path d="M21 5.5 V18.5" />
    <path d="M6.5 12 H10.5" />
    <path d="M8 9 L11 12 L8 15" />
    <path d="M17.5 12 H13.5" />
    <path d="M16 9 L13 12 L16 15" />
  </svg>
);

RippleDeleteIcon.displayName = "RippleDeleteIcon";

// Safe-area guides glyph: a 16:9 outer frame with four inner safe-margin
// corner ticks, matching `preview/SafeAreaGuides.tsx` without colliding with a
// marquee-select box.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Outer landscape frame enclosing four inner corner ticks for action/title safe
 * margins. One fixed glyph: pressed styling carries the on/off state.
 */
export const SafeAreaGuidesIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    <rect x="2" y="4" width="20" height="16" rx="2" />
    <path d="M6 10 V8 H8" />
    <path d="M16 8 H18 V10" />
    <path d="M18 14 V16 H16" />
    <path d="M8 16 H6 V14" />
  </svg>
);

SafeAreaGuidesIcon.displayName = "SafeAreaGuidesIcon";

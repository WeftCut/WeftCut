// The Changes switch's glyph: the ± of the Changes tab's stats inside a frame.
// Lucide's own `Diff` is the bare ±, which at the strip's 16 px reads as a
// typed character and weighs less than its framed neighbours (the marker's
// bookmark, the tacks' bubble). Not `GitCompare`: `GitCompareArrows` already
// marks a Group clip that contains changes, and the two read as one glyph.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * A rounded frame, lucide's `Square`, holding a plus over a minus on its
 * 24-unit grid. One fixed glyph: the strip's pressed styling carries the state.
 */
export const ChangesShownIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="M12 7v6" />
    <path d="M9 10h6" />
    <path d="M9 17h6" />
  </svg>
);

ChangesShownIcon.displayName = "ChangesShownIcon";

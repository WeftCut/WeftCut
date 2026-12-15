// The Changes switch's glyph: a rounded diff card holding a centred ± that
// mirrors the Changes tab's +/−/~ diff stats.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * A rounded frame holding a compact plus over a minus on lucide's 24-unit grid.
 * One fixed glyph: the strip's pressed styling carries the on/off state.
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
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <path d="M12 7.5v5" />
    <path d="M9.5 10h5" />
    <path d="M9.5 16.5h5" />
  </svg>
);

ChangesShownIcon.displayName = "ChangesShownIcon";

// Split-at-playhead glyph: a horizontal clip bisected by a capped playhead
// needle, matching the playhead silhouette in `FollowPlayheadIcon.tsx`.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Horizontal clip bar split into left and right halves by a playhead line.
 */
export const SplitAtPlayheadIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    {/* Filled cap without stroke so the playhead top stays crisp at 16 px. */}
    <path d="M9 3 H15 L12 6.8 Z" fill="currentColor" stroke="none" />
    <path d="M12 6 V21" />
    <path d="M8.5 17 H5 a2 2 0 0 1 -2-2 v-4 a2 2 0 0 1 2-2 h3.5" />
    <path d="M15.5 9 H19 a2 2 0 0 1 2 2 v4 a2 2 0 0 1 -2 2 h-3.5" />
  </svg>
);

SplitAtPlayheadIcon.displayName = "SplitAtPlayheadIcon";

// Timeline auto-scroll glyph: a playhead with its top cap and double advance
// chevrons (`»`) conveying forward viewport paging.

import type { SVGProps } from "react";

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * Playhead on the leading side paired with forward paging chevrons.
 *
 * One fixed glyph: the strip's pressed styling and `aria-pressed` carry the
 * on/off state.
 */
export const FollowPlayheadIcon = ({ size = 24, ...rest }: GlyphProps) => (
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
    <path d="M4.5 4 H11.5 L8 8.5 Z" fill="currentColor" stroke="none" />
    <path d="M8 7.5 V20" />
    <path d="M12.5 10 L16 13.5 L12.5 17" />
    <path d="M17.5 10 L21 13.5 L17.5 17" />
  </svg>
);

FollowPlayheadIcon.displayName = "FollowPlayheadIcon";

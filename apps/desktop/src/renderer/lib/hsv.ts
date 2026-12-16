// Hex ↔ HSV ↔ HSL for the colour picker's axes. Display-space sRGB throughout: the
// picker navigates the same 8-bit triplet the project stores.

export interface Hsv {
  /// Degrees, 0..360.
  h: number;
  /// 0..1.
  s: number;
  /// 0..1.
  v: number;
}

/// `#rgb` or `#rrggbb`, with or without the `#`, as lower-case `#rrggbb`; null
/// for anything else.
export function normalizeHex(text: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!m) return null;
  const digits = m[1]!.toLowerCase();
  return `#${digits.length === 3 ? [...digits].map((d) => d + d).join("") : digits}`;
}

/// A grey has no hue and black has no saturation either. `keep` supplies the
/// missing axes, so dragging through either end does not throw the picker back
/// to red.
export function hexToHsv(hex: string, keep?: Hsv): Hsv {
  const n = parseInt((normalizeHex(hex) ?? "#ffffff").slice(1), 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (max === 0) return { h: keep?.h ?? 0, s: keep?.s ?? 0, v: 0 };
  if (delta === 0) return { h: keep?.h ?? 0, s: 0, v: max };
  const sector =
    max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { h: sector * 60, s: delta / max, v: max };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const channel = (offset: number) => {
    const k = (offset + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return `#${[channel(5), channel(3), channel(1)]
    .map((c) => c.toString(16).padStart(2, "0"))
    .join("")}`;
}

export interface Hsl {
  /// Degrees, 0..360.
  h: number;
  /// 0..1.
  s: number;
  /// 0..1.
  l: number;
}

export function hsvToHsl({ h, s, v }: Hsv): Hsl {
  const l = v * (1 - s / 2);
  const room = Math.min(l, 1 - l);
  return { h, s: room === 0 ? 0 : (v - l) / room, l };
}

export function hslToHsv({ h, s, l }: Hsl): Hsv {
  const v = l + s * Math.min(l, 1 - l);
  return { h, s: v === 0 ? 0 : 2 * (1 - l / v), v };
}

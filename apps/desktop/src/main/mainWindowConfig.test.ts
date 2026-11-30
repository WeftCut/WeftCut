import { describe, expect, it } from "vitest";

import { LAYOUT_MINIMUM_WINDOW, LAYOUT_THEME_IDS, LAYOUT_THEMES } from "../shared/layout-theme";
import { mainWindowGeometryDefaults } from "./mainWindowConfig";

describe("main window constraints", () => {
  it.each(LAYOUT_THEME_IDS)('scales native minimum bounds for %s', (theme) => {
    const { widthScale, fontScale } = LAYOUT_THEMES[theme];
    expect(mainWindowGeometryDefaults(theme, { width: 3840, height: 2160 })).toMatchObject({
      minWidth: Math.round(LAYOUT_MINIMUM_WINDOW.width * widthScale),
      minHeight: Math.round(LAYOUT_MINIMUM_WINDOW.height * fontScale),
    });
  });
  it('caps minimums to the available logical work area, even below baseline', () => {
    expect(mainWindowGeometryDefaults('4k-wide', { width: 1280, height: 720 }))
      .toEqual({ width: 1280, height: 720, minWidth: 1280, minHeight: 720 });
    expect(mainWindowGeometryDefaults('1080p-standard', { width: 800, height: 600 }))
      .toEqual({ width: 800, height: 600, minWidth: 800, minHeight: 600 });
  });
  it('fits a large preset to the logical work area on a scaled display', () => {
    expect(mainWindowGeometryDefaults('4k-wide', { width: 1920, height: 1040 }))
      .toMatchObject({ width: 1920, height: 1040 });
    expect(mainWindowGeometryDefaults('1080p-standard', { width: 1920, height: 1040 }))
      .toMatchObject({ width: 1440, height: 900 });
    expect(mainWindowGeometryDefaults('invalid', { width: 3840, height: 2160 }))
      .toMatchObject({ width: 1440, height: 900 });
  });
});

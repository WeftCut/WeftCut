import { describe, expect, it } from "vitest";
import type { LayerParamsView } from "../ipc";
import { timelineLayerTheme } from "./layerTheme";

// A record, not an array, so a new content kind fails to compile here until
// it is listed.
const CONTENT_KINDS: Record<Exclude<LayerParamsView["kind"], "Color">, true> = {
  VideoClip: true,
  Audio: true,
  ImageOverlay: true,
  Text: true,
  Motif: true,
  CompositionRef: true,
};

describe("timelineLayerTheme", () => {
  it("themes content layers by kind alone, never by the project's color hint", () => {
    for (const kind of Object.keys(CONTENT_KINDS) as (keyof typeof CONTENT_KINDS)[]) {
      const red = timelineLayerTheme(kind, "#ff0000");
      expect(timelineLayerTheme(kind, "#00ff00"), kind).toEqual(red);
      expect([red.surface, red.accent], kind).not.toContain("#ff0000");
    }
  });

  it("preserves the real fill for color layers", () => {
    expect(timelineLayerTheme("Color", "#123456")).toEqual({
      surface: "#123456",
      accent: "transparent",
    });
  });
});

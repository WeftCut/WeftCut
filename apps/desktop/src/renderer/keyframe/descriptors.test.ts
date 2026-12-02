import { describe, expect, it } from "vitest";
import {
  animatableParams,
  paramRange,
  readParamTrack,
  readScaleLinked,
  COLOR_FILL,
} from "./descriptors";
import type { AnimTrack, LayerSummary } from "../ipc";

describe("animatableParams", () => {
  // The anchor pair is part of "the complete transform": it is a keyframeable
  // Animated track on the wire like the rest (main/state/model.ts), so leaving
  // it out here would silently deny it a stopwatch, a timeline lane and a
  // curve — the whole point of storing it as a track.
  const TRANSFORM = [
    "x", "y", "scale_x", "scale_y", "rotation_deg", "anchor_x", "anchor_y", "opacity",
  ];
  it("visual layers expose the complete transform plus opacity", () => {
    for (const kind of ["VideoClip", "ImageOverlay", "Motif"]) {
      expect(animatableParams(kind).map((d) => d.paramKey)).toEqual(TRANSFORM);
    }
  });
  it("Text adds the glyph colour after opacity", () => {
    expect(animatableParams("Text").map((d) => d.paramKey)).toEqual([...TRANSFORM, "color"]);
  });
  it("Audio exposes gain_db + pan", () => {
    expect(animatableParams("Audio").map((d) => d.paramKey)).toEqual(["gain_db", "pan"]);
  });
  it("Color exposes its fill colour and nothing else", () => {
    expect(animatableParams("Color")).toEqual([COLOR_FILL]);
  });
  it("a kind with no animatable params at all still answers an empty list", () => {
    expect(animatableParams("Nonesuch")).toEqual([]);
  });
  it("scaleLinked collapses the pair into ONE composite Scale for every visual kind", () => {
    for (const kind of ["VideoClip", "ImageOverlay", "Text", "Motif"]) {
      const linked = animatableParams(kind, true).filter((d) => d.valueKind === "number");
      expect(linked.map((d) => d.paramKey)).toEqual([
        "x", "y", "scale_x", "rotation_deg", "anchor_x", "anchor_y", "opacity",
      ]);
      const scale = linked[2]!;
      expect(scale.labelKey).toBe("property_panel.scale");
      expect(scale.fanOutKeys).toEqual(["scale_x", "scale_y"]);
    }
    // Non-transform kinds ignore the flag.
    expect(animatableParams("Audio", true).map((d) => d.paramKey)).toEqual(["gain_db", "pan"]);
    expect(animatableParams("Color", true)).toEqual([COLOR_FILL]);
  });
});

describe("readScaleLinked", () => {
  it("true only for an explicit true on the params view", () => {
    expect(readScaleLinked({ kind: "VideoClip", scale_linked: true } as unknown as LayerSummary["params"])).toBe(true);
    expect(readScaleLinked({ kind: "VideoClip", scale_linked: false } as unknown as LayerSummary["params"])).toBe(false);
    expect(readScaleLinked({ kind: "Color" } as unknown as LayerSummary["params"])).toBe(false);
  });
});

describe("readParamTrack", () => {
  it("reads the AnimTrack off the flattened params view", () => {
    const track: AnimTrack<number> = { mode: "Static", value: 0.5 };
    const params = { kind: "VideoClip", opacity: track } as unknown as LayerSummary["params"];
    expect(readParamTrack(params, "opacity")).toBe(track);
    expect(readParamTrack(params, "nope")).toBeNull();
  });
});

describe("ParamDescriptor metadata", () => {
  // Main refuses an authored value outside `paramRange` (authoredValue), so a
  // field bounded any wider offers values that fail, and any narrower hides
  // values main accepts.
  it("a ranged param's field is bounded by exactly the range main refuses outside of", () => {
    const checked = new Set<string>();
    for (const kind of ["VideoClip", "ImageOverlay", "Text", "Motif", "Audio", "Color"]) {
      for (const d of animatableParams(kind)) {
        const range = paramRange(d.paramKey);
        if (d.valueKind !== "number" || range === null) continue;
        expect([d.min, d.max], `${kind}.${d.paramKey}`).toEqual([...range]);
        checked.add(d.paramKey);
      }
    }
    expect(checked.size).toBeGreaterThan(0);
  });
});

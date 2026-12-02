import { describe, expect, test } from "vitest";
import { canonicalizeProps } from "./Rasterizer";
import type { MotifManifest } from "./catalog";

const sampleManifest: MotifManifest = {
  id: "lower-third-simple",
  name: "Simple Lower Third",
  version: 1,
  size: [800, 200],
  default_duration_s: 5.0,
  props_schema: {
    title: { type: "string", default: "Title", max_length: 80 },
    subtitle: { type: "string", default: "" },
    color: { type: "color", default: "#0050ff" },
  },
};

describe("canonicalizeProps", () => {
  test("keeps provided values and fills the rest", () => {
    const out = canonicalizeProps(
      { title: "Custom" },
      sampleManifest,
    );
    expect(out).toEqual({
      title: "Custom",
      subtitle: "",
      color: "#0050ff",
    });
  });
});

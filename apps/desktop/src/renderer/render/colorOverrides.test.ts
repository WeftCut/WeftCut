import { afterEach, describe, expect, it } from "vitest";
import { setColorOverride, withColorOverride } from "./colorOverrides";

const RED = { r: 255, g: 0, b: 0, a: 255 };
const BLUE = { r: 0, g: 0, b: 255, a: 128 };
const view = { color: RED, outline: { color: RED, width: 3 }, opacity: 1 };

afterEach(() => {
  setColorOverride(["a", "b"], "color", null);
  setColorOverride(["a", "b"], "outline", null);
});

describe("colorOverrides", () => {
  it("returns the same view while nothing is being picked", () => {
    setColorOverride(["b"], "color", BLUE);
    expect(withColorOverride("a", view)).toBe(view);
  });

  it("replaces only the named channel", () => {
    setColorOverride(["a"], "outline", BLUE);
    expect(withColorOverride("a", view)).toEqual({ ...view, outline: { color: BLUE, width: 3 } });
    setColorOverride(["a"], "color", BLUE);
    setColorOverride(["a"], "outline", null);
    expect(withColorOverride("a", view)).toEqual({ ...view, color: BLUE });
  });

  it("does not give an outline to a layer without one", () => {
    setColorOverride(["a"], "outline", BLUE);
    expect(withColorOverride("a", { ...view, outline: null }).outline).toBeNull();
  });
});

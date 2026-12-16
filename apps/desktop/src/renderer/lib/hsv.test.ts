import { describe, expect, it } from "vitest";
import { hexToHsv, hsvToHex, normalizeHex } from "./hsv";

describe("hsv", () => {
  it("round-trips every 8-bit triplet it is given", () => {
    // A coprime stride walks all three channels without 16 million cases.
    for (let n = 0; n <= 0xffffff; n += 4099) {
      const hex = `#${n.toString(16).padStart(6, "0")}`;
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    }
  });

  it("maps the primaries to their hue", () => {
    expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 1, v: 1 });
    expect(hexToHsv("#00ff00")).toEqual({ h: 120, s: 1, v: 1 });
    expect(hexToHsv("#0000ff")).toEqual({ h: 240, s: 1, v: 1 });
  });

  it("reads a hue of 360 as red", () => {
    expect(hsvToHex({ h: 360, s: 1, v: 1 })).toBe("#ff0000");
  });

  it("keeps the axes a grey or black cannot carry", () => {
    const keep = { h: 200, s: 0.7, v: 0.5 };
    expect(hexToHsv("#808080", keep)).toMatchObject({ h: 200, s: 0 });
    expect(hexToHsv("#000000", keep)).toEqual({ h: 200, s: 0.7, v: 0 });
  });

  it("normalizes short, bare and upper-case hex and refuses the rest", () => {
    expect(normalizeHex("F80")).toBe("#ff8800");
    expect(normalizeHex(" #A1B2C3 ")).toBe("#a1b2c3");
    for (const bad of ["", "#12", "#12345", "#11223344", "red"]) expect(normalizeHex(bad)).toBeNull();
  });
});

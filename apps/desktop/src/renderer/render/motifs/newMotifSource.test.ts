import { describe, it, expect } from "vitest";
import { newMotifSource } from "./newMotifSource";
import { validateManifest } from "../../../shared/motifs/catalog";

describe("newMotifSource", () => {
  it("produces a valid manifest + a motif.define HTML carrying the given name", () => {
    const { manifest, html } = newMotifSource("My Overlay");
    expect(() => validateManifest(manifest)).not.toThrow();
    expect(manifest.name).toBe("My Overlay");
    expect(html).toContain("motif.define");
    expect(html).not.toContain('id="motif-manifest"');
    expect((manifest.props_schema.title as { default: string }).default).toBe("My Overlay");
  });
});

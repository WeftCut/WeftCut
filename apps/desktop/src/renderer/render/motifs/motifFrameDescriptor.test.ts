import { afterEach, describe, expect, it, vi } from "vitest";
import type { FaceIndexEntry, FontIndex } from "../../../shared/fonts/types";
import { getMotif, resolveMotifContentDurationUs } from "./catalog";
import { motifFrameDescriptor } from "./motifFrameDescriptor";
import { resetMotifPreview, setMotifPreviewProps } from "./previewOverlay";
import { motifContentFrame, motifFrameCacheKey } from "./motifFrames";
import { canonicalizeProps } from "./Rasterizer";
import { holdBuiltinMotifs } from "../../testing/projectMotifs";

// The project these tests render holds the built-ins.
holdBuiltinMotifs();

const fontIndex = vi.hoisted(() => ({ current: { revision: 0, complete: true, faces: [] } as FontIndex }));
vi.mock("../fonts/fontIndexStore", () => ({ getFontIndex: () => fontIndex.current }));

function view(props: Record<string, unknown>, srcInUs = 0): any {
  return { motif_id: "countdown", x: 0, y: 0, scale_x: 1, scale_y: 1, opacity: 1, src_in_us: srcInUs, props };
}

describe("motifFrameDescriptor", () => {
  const tpl = getMotif("countdown")!;
  it("a capped countdown spans its `seconds` prop, and its key moves with props, size, fps and duration only", () => {
    const v = view({ seconds: 6, accent: "#ff3366" });
    const d = motifFrameDescriptor(v, 2_000_000, 5_000_000, 30, 1, tpl)!;
    expect(d.contentDurationFrames).toBe(180);
    expect(d.contentFrame).toBe(60);
    // Another frame of the same content, or another layer width, is the same content.
    expect(motifFrameDescriptor(v, 3_000_000, 5_000_000, 30, 1, tpl)!.cacheKey).toBe(d.cacheKey);
    expect(motifFrameDescriptor(v, 2_000_000, 8_000_000, 30, 1, tpl)!.cacheKey).toBe(d.cacheKey);
    const resized = { ...tpl, manifest: { ...tpl.manifest, size: [240, 240] as [number, number] } };
    for (const other of [
      motifFrameDescriptor(view({ seconds: 6, accent: "#00ff00" }), 2_000_000, 5_000_000, 30, 1, tpl)!,
      motifFrameDescriptor(v, 2_000_000, 5_000_000, 30, 1, resized)!,
      motifFrameDescriptor(v, 2_000_000, 5_000_000, 25, 1, tpl)!,
    ]) expect(other.cacheKey).not.toBe(d.cacheKey);
    // Duration alone: an uncapped Motif spans its layer, so only the width differs.
    const { max_duration_s: _s, max_duration_prop: _p, ...uncappedManifest } = tpl.manifest;
    const uncapped = { ...tpl, manifest: uncappedManifest };
    expect(motifFrameDescriptor(v, 0, 4_000_000, 30, 1, uncapped)!.cacheKey)
      .not.toBe(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, uncapped)!.cacheKey);
  });
  it("applies src_in for a windowed layer", () => {
    const d = motifFrameDescriptor(view({ seconds: 6 }, 1_000_000), 0, 6_000_000, 30, 1, tpl)!;
    expect(d.srcInUs).toBe(1_000_000);
    expect(d.contentFrame).toBe(30);
    expect(d.contentDurationFrames).toBeGreaterThan(0);
  });
  it("content_duration_s: holds + dedups the tail, never windows", () => {
    const holdable: typeof tpl = {
      manifest: {
        id: "holdable",
        name: "Holdable",
        version: 1,
        size: [1280, 320],
        default_duration_s: 5,
        content_duration_s: 0.8,
        props_schema: {},
      },
      hasParamsUi: false,
    };
    // Layer 5 s wide; sample tInLayer = 3 s — well past the 0.8 s content.
    const d = motifFrameDescriptor(view({}, 1_000_000), 3_000_000, 5_000_000, 30, 1, holdable)!;
    expect(d.contentDurationUs).toBe(800_000);
    expect(d.contentDurationFrames).toBe(24); // round(0.8 * 30)
    expect(d.srcInUs).toBe(0); // holdable never windows, even with src_in set
    expect(d.contentFrame).toBe(d.contentDurationFrames - 1); // clamped to last → deduped hold
  });

  it("uncapped motif uses layer width as content duration and ignores src_in", () => {
    const uncapped: typeof tpl = {
      ...tpl,
      manifest: {
        id: tpl.manifest.id,
        name: tpl.manifest.name,
        version: tpl.manifest.version,
        size: tpl.manifest.size,
        default_duration_s: tpl.manifest.default_duration_s,
        props_schema: tpl.manifest.props_schema,
      },
    };
    const durationUs = 4_000_000;
    const d = motifFrameDescriptor(view({}, 1_000_000), 2_000_000, durationUs, 30, 1, uncapped)!;
    expect(d.contentDurationUs).toBe(durationUs);
    expect(d.srcInUs).toBe(0);               // src_in ignored when uncapped

    // A trim or split leaves a content window and a retime a rate; neither
    // windows a Motif that fills its layer: it plays from frame 0 over the
    // layer's own length.
    const cut = { ...view({}, 1_000_000), content_window: { in_us: 1_000_000, out_us: 3_000_000 },
      time_map: { rate: { num: 2, den: 1 } } };
    const piece = motifFrameDescriptor(cut, 1_000_000, 2_000_000, 30, 1, uncapped)!;
    expect(piece.contentDurationUs).toBe(2_000_000);
    expect(piece.srcInUs).toBe(0);
    expect(piece.contentFrame).toBe(30);
  });

  it("marks the keys of a Motif that fills its layer apart from frames captured on its default duration", () => {
    const { max_duration_s: _s, max_duration_prop: _p, ...uncappedManifest } = tpl.manifest;
    const d = motifFrameDescriptor(view({}), 0, 5_000_000, 30, 1, { ...tpl, manifest: uncappedManifest })!;
    const unmarked = motifFrameCacheKey({ motifId: d.motifId, version: tpl.manifest.version, contentHash: d.contentHash,
      canonicalProps: d.canonicalProps, renderW: d.renderW, renderH: d.renderH, fpsNum: 30, fpsDen: 1, durationFrames: d.contentDurationFrames });
    expect(d.cacheKey).not.toBe(unmarked);
    // A capped Motif's key is untouched.
    const capped = motifFrameDescriptor(view({ seconds: 6 }), 0, 5_000_000, 30, 1, tpl)!;
    expect(capped.cacheKey).toBe(motifFrameCacheKey({ motifId: capped.motifId, version: tpl.manifest.version, contentHash: capped.contentHash,
      canonicalProps: capped.canonicalProps, renderW: capped.renderW, renderH: capped.renderH, fpsNum: 30, fpsDen: 1, durationFrames: capped.contentDurationFrames }));
  });

  it("yields a descriptor even when a layer carries an unknown prop (lenient render)", () => {
    const motif = { manifest: { id: "u", name: "U", version: 1, size: [100, 100] as [number, number],
      default_duration_s: 5, props_schema: { title: { type: "string", default: "Hi" } } } };
    const view = { kind: "Motif", motif_id: "u", props: { title: "Yo", stale: 1 }, x: 0, y: 0,
      scale_x: 1, scale_y: 1, opacity: 1, src_in_us: 0 } as never;
    const desc = motifFrameDescriptor(view, 0, 5_000_000, 30, 1, motif as never);
    expect(desc).not.toBeNull();
    expect(desc!.canonicalProps.title).toBe("Yo");
    expect("stale" in desc!.canonicalProps).toBe(false);
  });

  it("cacheKey changes when the motif's content_hash changes (an edit hot-reloads)", () => {
    const v = view({});
    const base = { manifest: { id: "d1", name: "X", version: 1, size: [100, 100] as [number, number],
      default_duration_s: 5, props_schema: {}, content_hash: "hashA" } };
    const edited = { manifest: { ...base.manifest, content_hash: "hashB" } };
    const a = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, base as never)!;
    const b = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, edited as never)!;
    expect(a.cacheKey).not.toBe(b.cacheKey);
  });

  it("cacheKey is stable when content_hash is unchanged", () => {
    const v = view({});
    const m = { manifest: { id: "d1", name: "X", version: 1, size: [100, 100] as [number, number],
      default_duration_s: 5, props_schema: {}, content_hash: "hashA" } };
    const a = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, m as never)!;
    const b = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, m as never)!;
    expect(a.cacheKey).toBe(b.cacheKey);
  });
});

describe("motifFrameDescriptor preview overlay", () => {
  const tpl = getMotif("countdown")!;
  afterEach(() => resetMotifPreview());

  it("layers pending props over the view for the frame AND the cache key", () => {
    const v = view({ seconds: 6, accent: "#ff3366" });
    const committed = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-a")!;
    setMotifPreviewProps("layer-a", { accent: "#00ff00" });
    const previewed = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-a")!;
    expect(previewed.canonicalProps.accent).toBe("#00ff00");
    expect(previewed.cacheKey).not.toBe(committed.cacheKey);
  });

  it("flags overlayActive only when a patch actually applied to THIS layer", () => {
    // The flag — not the key contents — is what routes the sprite's frame to
    // the overlay lane, so it must track patch PRESENCE exactly: no layerId or
    // a layer without a pending patch is the committed path; any pending patch
    // for the layer is the overlay lane (even one the canonicalize drops).
    const v = view({ seconds: 6, accent: "#ff3366" });
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl)!.overlayActive).toBe(false);
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-a")!.overlayActive).toBe(false);
    setMotifPreviewProps("layer-a", { accent: "#00ff00" });
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-a")!.overlayActive).toBe(true);
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-b")!.overlayActive).toBe(false);
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl)!.overlayActive).toBe(false);
  });

  it("only the named layer sees the overlay", () => {
    const v = view({ seconds: 6, accent: "#ff3366" });
    setMotifPreviewProps("layer-a", { accent: "#00ff00" });
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-b")!.canonicalProps.accent)
      .toBe("#ff3366");
  });

  it("a caller that omits layerId describes the COMMITTED state", () => {
    // The disk baker, the bake status readout and the export bake all take this
    // branch — a live preview must never reach them.
    const v = view({ seconds: 6, accent: "#ff3366" });
    setMotifPreviewProps("layer-a", { accent: "#00ff00" });
    expect(motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl)!.canonicalProps.accent)
      .toBe("#ff3366");
  });

  it("a pending duration prop moves the content window like a committed one", () => {
    const v = view({ seconds: 6 });
    setMotifPreviewProps("layer-a", { seconds: 3 });
    const d = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, tpl, "layer-a")!;
    expect(d.contentDurationUs).toBe(3_000_000);
  });
});

describe('motifFrameCacheKey media keys', () => {
  it('leave a key without pictures as it was, and change with the picture', () => {
    const base = { motifId: 'm', version: 1, canonicalProps: { photo: 'img' }, renderW: 10, renderH: 10, fpsNum: 25, fpsDen: 1, durationFrames: 5 }
    const plain = motifFrameCacheKey(base)
    // The props are the last segment of a key without pictures.
    expect(plain.endsWith(`|${JSON.stringify(base.canonicalProps)}`)).toBe(true)
    const h1 = motifFrameCacheKey({ ...base, mediaKeys: { photo: 'h1' } })
    expect(h1.startsWith(`${plain}|`)).toBe(true)
    expect(h1).not.toBe(motifFrameCacheKey({ ...base, mediaKeys: { photo: 'h2' } }))
  })
})

describe('motifFrameCacheKey font keys', () => {
  const face = (family: string, sha: string, weight = 400): FaceIndexEntry =>
    ({ families: [family], weight, italic: false, source: 'system', sha256: sha.repeat(64), size: 1, ttcIndex: null });
  const indexOf = (...faces: FaceIndexEntry[]): FontIndex => ({ revision: 1, complete: true, faces });
  afterEach(() => { fontIndex.current = indexOf(); });

  it('change when a font prop resolves to another face, and ride the capture with those faces', () => {
    const headline = getMotif('clipping-headline')!;
    const v = { ...view({}), motif_id: 'clipping-headline' };
    fontIndex.current = indexOf(face('Anton', 'a'), face('Anton', 'b', 700));
    const before = motifFrameDescriptor(v, 0, 2_000_000, 30, 1, headline)!;
    expect(before.fonts?.filter(f => f.family === 'Anton').map(f => f.sha256)).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    fontIndex.current = indexOf(face('Anton', 'c'), face('Anton', 'b', 700));
    const after = motifFrameDescriptor(v, 0, 2_000_000, 30, 1, headline)!;
    expect(after.cacheKey).not.toBe(before.cacheKey);
    expect(after.fonts?.map(f => f.sha256)).toContain('c'.repeat(64));
  });

  it('leave the key of a Motif without font props byte-for-byte as it was', () => {
    const countdown = getMotif('countdown')!;
    const v = view({ seconds: 6 });
    fontIndex.current = indexOf(face('Anton', 'a'));
    const d = motifFrameDescriptor(v, 0, 5_000_000, 30, 1, countdown)!;
    const { contentDurationFrames } = motifContentFrame(0, 0, resolveMotifContentDurationUs(countdown.manifest, v.props)!, 30, 1);
    expect(d.cacheKey).toBe(motifFrameCacheKey({
      motifId: 'countdown', version: countdown.manifest.version, canonicalProps: canonicalizeProps(v.props, countdown.manifest),
      renderW: countdown.manifest.size[0], renderH: countdown.manifest.size[1], fpsNum: 30, fpsDen: 1, durationFrames: contentDurationFrames,
    }));
    expect(d.fonts).toBeUndefined();
  });
});

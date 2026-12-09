import { describe, expect, it } from "vitest";

import type { LayerSummary, MediaSummary, TrackSummary } from "../ipc";
import { compositionFixture, summaryFixture } from "../testing/summaryFixture";
import { thrownFault } from "../../shared/exportFaultError";
import { failedImagesFault, openFailure } from "./exportMediaFaults";

// An export fails, naming the item, where preview would draw nothing: an image
// the exported range draws that did not load, a source that would not open.

const S = 1_000_000;
const stat = (v: number) => ({ mode: "Static" as const, value: v });

const image = (id: string, mediaId: string, tStartUs: number, tEndUs: number, over: Partial<LayerSummary> = {}): LayerSummary => ({
  id, label: null, t_start_us: tStartUs, t_end_us: tEndUs, kind: "ImageOverlay", color_hint: "#000", enabled: true, locked: false,
  params: { kind: "ImageOverlay", media_id: mediaId, x: stat(0), y: stat(0), scale_x: stat(1), scale_y: stat(1), rotation_deg: stat(0),
    opacity: stat(1), anchor_x: stat(0.5), anchor_y: stat(0.5) },
  effects: [], ...over,
} as unknown as LayerSummary);

const group = (id: string, compositionId: string, tStartUs: number, tEndUs: number, srcInUs: number): LayerSummary => ({
  id, label: null, t_start_us: tStartUs, t_end_us: tEndUs, kind: "CompositionRef", color_hint: "#000", enabled: true, locked: false,
  params: { kind: "CompositionRef", composition_id: compositionId, composition_label: null, src_in_us: srcInUs, src_out_us: srcInUs + (tEndUs - tStartUs),
    x: stat(0), y: stat(0), scale_x: stat(1), scale_y: stat(1), scale_linked: true, rotation_deg: stat(0), opacity: stat(1), anchor_x: stat(0.5), anchor_y: stat(0.5) },
  effects: [],
} as unknown as LayerSummary);

const track = (id: string, layers: LayerSummary[], enabled = true): TrackSummary =>
  ({ id, kind: "Video", label: id, enabled, locked: false, muted: false, solo: false, role: null, transient: true, layers } as unknown as TrackSummary);

const media = (id: string, label: string): MediaSummary => ({ id, label, path: `/home/u/Project/Media/${label}` } as unknown as MediaSummary);

describe("failedImagesFault", () => {
  // logo plays [0, 1 s); late [2 s, 3 s); off is disabled; a Group placed at
  // [0, 1 s) shows its own [1 s, 2 s), which holds inner, and hidden plays in
  // the Group's [0, 1 s), outside that window.
  const summary = summaryFixture({
    root: { duration_us: 3 * S, tracks: [
      track("t1", [image("logo", "m-logo", 0, S), image("late", "m-late", 2 * S, 3 * S), image("off", "m-off", 0, S, { enabled: false })]),
      track("t2", [group("g", "comp-g", 0, S, S)]),
    ] },
    groups: [compositionFixture({ id: "comp-g", duration_us: 2 * S, tracks: [track("gt", [image("inner", "m-inner", S, 2 * S), image("hidden", "m-hidden", 0, S)])] })],
    media: [media("m-logo", "logo.png"), media("m-late", "late.png"), media("m-off", "off.png"), media("m-inner", "inner.png"), media("m-hidden", "hidden.png")],
  });
  const failed = (layerId: string, mediaId: string) => ({ layerId, mediaId, reason: "the file could not be read (HTTP 404)" });
  const all = [failed("logo", "m-logo"), failed("late", "m-late"), failed("off", "m-off"), failed("inner", "m-inner"), failed("hidden", "m-hidden")];

  it("names the images the range draws, Groups entered through their window, as MediaUnreadable at decode", () => {
    const fault = failedImagesFault(summary, { startUs: 0, endUs: S }, all);
    expect(fault).toMatchObject({ error: "MediaUnreadable", stage: "decode", media: [
      { media_id: "m-logo", label: "logo.png", path: "/home/u/Project/Media/logo.png" },
      { media_id: "m-inner", label: "inner.png" },
    ] });
    expect(fault?.detail).toContain("HTTP 404");
  });

  it("an image the range does not draw is no failure: outside it, disabled, or outside its Group's window", () => {
    expect(failedImagesFault(summary, { startUs: S, endUs: 2 * S }, all)).toBeNull();
    expect(failedImagesFault(summary, { startUs: 0, endUs: 3 * S }, [failed("off", "m-off"), failed("hidden", "m-hidden")])).toBeNull();
  });
});

describe("openFailure", () => {
  const clip = { media_id: "m1", label: "clip.mov", path: "/home/u/Project/Media/clip.mov" };

  it("a source that will not open is MediaUnreadable at decode, naming it, its own words as the detail", () => {
    const error = openFailure(new Error("Input has an unsupported or unrecognizable format."), clip);
    expect(thrownFault(error)).toEqual({ error: "MediaUnreadable", media: [clip], stage: "decode", detail: "Input has an unsupported or unrecognizable format." });
  });

  it("keeps a rejection that names another cause, and a cancel", () => {
    const busy = new Error('resource-capacity-exceeded: {"availableMiB":0,"kind":"blocked","reason":"busy","requestedMiB":64,"revision":1,"workMiB":512}');
    expect(openFailure(busy, clip)).toBe(busy);
    const controller = new AbortController();
    controller.abort();
    const cancelled = new Error("aborted");
    expect(openFailure(cancelled, clip, controller.signal)).toBe(cancelled);
  });
});

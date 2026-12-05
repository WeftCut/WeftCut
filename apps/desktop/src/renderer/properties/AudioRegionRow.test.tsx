// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { updateLayerParamTracks, logEmit, audioFxReverify } = vi.hoisted(() => ({
  audioFxReverify: vi.fn(async () => {}),
  updateLayerParamTracks: vi.fn(
    async (_layerId: string, _entries: [string, unknown][]) => {},
  ),
  logEmit: vi.fn(async () => {}),
}));
vi.mock("../ipc", () => ({ updateLayerParamTracks, logEmit, audioFxReverify }));
// `initReactI18next` is part of the mock because the real i18n singleton
// (reached through errors/tryMutate's refusal copy) calls `.use()` on it at
// import time.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
// Base UI's NumberField has no business in these tests; the stub surfaces the
// wired value and lets a change fire the commit.
vi.mock("../components/AppNumberField", () => ({
  AppNumberField: ({
    value,
    onCommit,
    ariaLabel,
  }: {
    value: number | null;
    onCommit?: (v: number) => void;
    ariaLabel?: string;
  }) => (
    <input
      aria-label={ariaLabel}
      value={String(value)}
      onChange={(e) => onCommit?.(Number(e.currentTarget.value))}
    />
  ),
}));

import { AudioRegionRow } from "./AudioRegionRow";
import type { AnimTrack, EffectView, LayerSummary } from "../ipc";
import { clear as clearAudioFx, hydrate } from "../state/audioFxStore";
import {
  regionFocus,
  useAudioRegionFocusStore,
} from "../state/audioRegionFocusStore";
import { useAudioRegionArmStore } from "../timeline/audioRegionArmStore";

const REGION = { inKey: "profile_in_us", outKey: "profile_out_us", minUs: 250_000 };
const SIG = "a".repeat(64);

/// A 3 s clip starting 2 s into its media, so the source span is
/// [2 s, 5 s) — distinct from the composition span on purpose: region bounds
/// are SOURCE time and a test that shares the two numbers proves nothing.
function audioLayer(clipUs = 3_000_000): LayerSummary {
  return {
    id: "L1",
    t_start_us: 1_000_000,
    t_end_us: 1_000_000 + clipUs,
    effects: [],
    params: { kind: "Audio", src_in_us: 2_000_000 },
  } as unknown as LayerSummary;
}

function denoise(bounds: { inUs?: number; outUs?: number } = {}): EffectView {
  const params: Record<string, AnimTrack<number>> = {};
  if (bounds.inUs !== undefined) params[REGION.inKey] = { mode: "Static", value: bounds.inUs };
  if (bounds.outUs !== undefined) params[REGION.outKey] = { mode: "Static", value: bounds.outUs };
  return { id: "E1", kind: "audio.denoise", enabled: true, params };
}

const onMutated = vi.fn(async () => {});

function renderRow(effect: EffectView, layer = audioLayer()) {
  return render(
    <AudioRegionRow layer={layer} effect={effect} region={REGION} onMutated={onMutated} />,
  );
}

function stateLine(): string | null {
  return screen.queryByTestId("audio-region-state")?.textContent ?? null;
}

/// A bake that satisfies its own desire — the ready case.
function readyFx() {
  hydrate({
    L1: {
      desired_sig: SIG,
      ready: {
        sig: SIG,
        media_hash: "deadbeef",
        audio_path: "/cache/audio/deadbeef.fx.conform",
        peaks_path: "/cache/audio/waveforms/deadbeef.fx.v4.peaks",
      },
      pending: null,
      error: null,
    },
  });
}

beforeEach(() => {
  clearAudioFx();
  useAudioRegionFocusStore.setState({ mounted: [] });
  useAudioRegionArmStore.setState({ armed: null });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AudioRegionRow state line", () => {
  it("asks for a region while either bound is unwritten", () => {
    renderRow(denoise());
    expect(stateLine()).toBe("effects.audio.region_needed");
    cleanup();
    renderRow(denoise({ inUs: 2_200_000 }));
    expect(stateLine()).toBe("effects.audio.region_needed");
  });

  it("calls out a span shorter than the filter can learn from", () => {
    renderRow(denoise({ inUs: 2_200_000, outUs: 2_300_000 }));
    expect(stateLine()).toBe("effects.audio.region_too_short");
  });

  // Region bounds are source time, so a trim can move the clip's window off
  // the region without invalidating the bake — the card says so.
  it("calls out a region outside the part of the media this clip plays", () => {
    renderRow(denoise({ inUs: 10_000_000, outUs: 11_000_000 }));
    expect(stateLine()).toBe("effects.audio.region_offscreen");
  });

  it("says nothing once the bake is ready", () => {
    readyFx();
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(stateLine()).toBeNull();
  });

  it("reports a running bake", () => {
    hydrate({ L1: { desired_sig: SIG, ready: null, pending: SIG, error: null } });
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(stateLine()).toBe("effects.audio.status.pending");
  });

  const failed = (cause: "conform" | "bake") =>
    hydrate({
      L1: {
        desired_sig: SIG,
        ready: null,
        pending: null,
        error: { cause, message: "ffmpeg exited 1", effect_id: "E1", kind: "audio.denoise" },
      },
    });

  // A silent fallback is not what the user heard, so a failure is said; it is
  // said as what could not be done, with ffmpeg's words kept off the line.
  it("says which step failed, and keeps the technical detail as the line's tooltip", () => {
    failed("conform");
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(stateLine()).toBe("effects.audio.status.failed_conform");
    expect(screen.getByTestId("audio-region-state").getAttribute("title")).toBe("ffmpeg exited 1");
    cleanup();
    failed("bake");
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(stateLine()).toBe("effects.audio.status.failed_bake");
  });

  it("offers Retry on a failure, which asks the baker for another attempt at this clip", () => {
    failed("conform");
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    fireEvent.click(screen.getByTestId("audio-region-retry"));
    expect(audioFxReverify).toHaveBeenCalledTimes(1);
    expect(audioFxReverify).toHaveBeenCalledWith("L1");
  });

  it("offers no Retry while a bake runs, when it is ready, or for a region problem", () => {
    hydrate({ L1: { desired_sig: SIG, ready: null, pending: SIG, error: null } });
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(screen.queryByTestId("audio-region-retry")).toBeNull();
    cleanup();
    readyFx();
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(screen.queryByTestId("audio-region-retry")).toBeNull();
    cleanup();
    // The region outranks a published failure: Retry would bake nothing.
    failed("bake");
    renderRow(denoise());
    expect(screen.queryByTestId("audio-region-retry")).toBeNull();
  });

  // An incomplete region keeps the effect out of the chain entirely, so any
  // status the baker last published describes a PREVIOUS region.
  it("a region problem outranks the published status", () => {
    hydrate({ L1: { desired_sig: SIG, ready: null, pending: SIG, error: null } });
    renderRow(denoise());
    expect(stateLine()).toBe("effects.audio.region_needed");
  });
});

describe("AudioRegionRow bounds", () => {
  it("shows both bounds in source seconds", () => {
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    expect(within(screen.getByTestId("audio-region-in")).getByRole("textbox")).toHaveProperty(
      "value",
      "2.2",
    );
    expect(within(screen.getByTestId("audio-region-out")).getByRole("textbox")).toHaveProperty(
      "value",
      "3",
    );
  });

  // One edit is one undo entry covering the pair, so a region typed into an
  // empty card lands whole instead of as a key its sibling cannot complete.
  it("an edit to either field commits both keys as ONE batch", () => {
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    fireEvent.change(within(screen.getByTestId("audio-region-in")).getByRole("textbox"), {
      target: { value: "2.5" },
    });
    expect(updateLayerParamTracks).toHaveBeenCalledTimes(1);
    expect(updateLayerParamTracks).toHaveBeenCalledWith("L1", [
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_500_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 3_000_000 }],
    ]);
  });

  const typeBound = (bound: "in" | "out", seconds: string) =>
    fireEvent.change(
      within(screen.getByTestId(`audio-region-${bound}`)).getByRole("textbox"),
      { target: { value: seconds } },
    );

  const committed = () => updateLayerParamTracks.mock.calls[0]?.[1];

  // A field can only say one number, and half a region reads as no region at
  // all — so the sibling is derived rather than left absent or zeroed.
  it("derives the missing out bound from a first in edit", () => {
    renderRow(denoise());
    typeBound("in", "2.5");
    expect(committed()).toEqual([
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_500_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 2_750_000 }],
    ]);
  });

  it("derives the missing in bound from a first out edit", () => {
    renderRow(denoise());
    typeBound("out", "3");
    expect(committed()).toEqual([
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_750_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 3_000_000 }],
    ]);
  });

  // The derived pair lands inside the part of the media this clip plays, even
  // when the typed number does not: the span is [2 s, 5 s) here.
  it("slides a derived pair back inside the clip's span", () => {
    renderRow(denoise());
    typeBound("out", "1.5");
    expect(committed()).toEqual([
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_000_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 2_250_000 }],
    ]);
  });

  // Never an inverted pair and never one shorter than the filter can learn
  // from: the typed bound stops a whole minimum span short of its sibling.
  it("holds a typed bound a whole minimum span away from its sibling", () => {
    renderRow(denoise({ inUs: 2_200_000, outUs: 3_000_000 }));
    typeBound("in", "4");
    expect(committed()).toEqual([
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_750_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 3_000_000 }],
    ]);
  });

  // A trim can leave a region the clip no longer reaches; a later field edit
  // rebuilds the pair around what was typed instead of keeping the stale half.
  it("rebuilds the pair when the stored sibling is outside the clip's span", () => {
    renderRow(denoise({ inUs: 10_000_000, outUs: 11_000_000 }));
    typeBound("out", "3");
    expect(committed()).toEqual([
      ["effects[E1].params[profile_in_us]", { mode: "Static", value: 2_750_000 }],
      ["effects[E1].params[profile_out_us]", { mode: "Static", value: 3_000_000 }],
    ]);
  });

  // The arm button is disabled on a clip this short; the fields refuse for the
  // same reason — no pair inside that span is one the bake would accept.
  it("writes nothing on a clip shorter than the minimum span", () => {
    renderRow(denoise(), audioLayer(200_000));
    typeBound("in", "2.1");
    expect(updateLayerParamTracks).not.toHaveBeenCalled();
  });
});

describe("AudioRegionRow arming", () => {
  it("arms the timeline with the ids, both param keys and the minimum span", async () => {
    renderRow(denoise());
    await userEvent.click(screen.getByTestId("audio-region-select"));
    expect(useAudioRegionArmStore.getState().armed).toEqual({
      layerId: "L1",
      effectId: "E1",
      inKey: "profile_in_us",
      outKey: "profile_out_us",
      minUs: 250_000,
    });
  });

  // A clip shorter than the minimum span has no region to paint, so the button
  // says why instead of arming a gesture that could never commit.
  it("is disabled with a reason on a clip shorter than the minimum span", async () => {
    renderRow(denoise(), audioLayer(200_000));
    const button = screen.getByTestId("audio-region-select");
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("title")).toBe("effects.audio.select_region_too_short");
    await userEvent.click(button);
    expect(useAudioRegionArmStore.getState().armed).toBeNull();
  });

  it("carries no tooltip when the clip is long enough", () => {
    renderRow(denoise());
    expect(screen.getByTestId("audio-region-select").getAttribute("title")).toBeNull();
  });
});

describe("AudioRegionRow band focus", () => {
  it("claims the band while on screen and releases it on unmount", () => {
    const { unmount } = renderRow(denoise());
    expect(regionFocus()).toEqual({ layerId: "L1", effectId: "E1" });
    unmount();
    expect(regionFocus()).toBeNull();
  });
});

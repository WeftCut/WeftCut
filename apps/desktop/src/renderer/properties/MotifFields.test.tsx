// @vitest-environment jsdom
//
// Integration coverage for the Motif fallback form: schema in → fields out →
// commits out. Pins the panel-side commit contract — every field edit lands as
// ONE `updateLayerParams` patch carrying ONLY the changed key (the state
// actor's key-wise props merge depends on that), string/number commit on
// blur/Enter, enum commits immediately, color once its picker closes, with
// the alpha its value had.
//
// Field queries use case-insensitive `.`-separator patterns (e.g. /^bg.color$/i)
// so they match the label whether it renders as the raw prop key or its
// Title Case form — the queries pin wiring and commit shape, not label cosmetics.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../i18n";
import type { LayerSummary, TrackSummary } from "../ipc";

vi.mock("../ipc", async (importActual) => {
  const actual = await importActual<typeof import("../ipc")>();
  return {
    ...actual,
    updateLayer: vi.fn().mockResolvedValue(undefined),
    updateLayerParams: vi.fn().mockResolvedValue(undefined),
  };
});

import { updateLayerParams } from "../ipc";
import { useProjectTrust } from "../motifs/projectTrust";
import { setProjectMotifs, type MotifManifest } from "../render/motifs/catalog";
import { clearPropSectionMemory } from "./PropSection";

// Mock AppSwitch to a plain button so jsdom never hits Base UI's PointerEvent
// constructor — same convention as panels/AttributePanel.test.tsx.
vi.mock("../components/AppSwitch", () => ({
  AppSwitch: ({ checked, onCheckedChange, ariaLabel, disabled }: {
    checked: boolean;
    onCheckedChange: (v: boolean) => void;
    ariaLabel?: string;
    disabled?: boolean;
  }) => (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

const fontFamilies = vi.hoisted(() => vi.fn());
vi.mock("../components/fontFamilies", () => ({ getFontFamilies: fontFamilies }));

import { AttributePanel } from "./PropertyPanel";
import { dragColors, hexBox, swatchHex } from "../testing/colorPicker";
import { motifPreviewProps } from "../render/motifs/previewOverlay";

// jsdom has no PointerEvent; Base UI's Select reads MouseEvent's client coords.
(window as unknown as { PointerEvent: unknown }).PointerEvent = window.MouseEvent;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  clearPropSectionMemory();
  setProjectMotifs([]);
});

// One prop per PropSpec variant, plus a second number so BOTH sides of the
// step heuristic (≤10-wide range → 0.1, otherwise 1) are exercised.
const TEST_MANIFEST: MotifManifest = {
  id: "test-props-motif",
  name: "Test Props",
  version: 1,
  size: [640, 360],
  default_duration_s: 5,
  status: "installed",
  props_schema: {
    title: { type: "string", default: "Hello", max_length: 40 },
    bg_color: { type: "color", default: "#00000000" },
    speed: { type: "number", default: 1, min: 0, max: 4 },
    count: { type: "number", default: 50, min: 0, max: 100 },
    effect: { type: "enum", default: "karaoke", options: ["typewriter", "karaoke"] },
  },
};

function motifTrack(motifId: string, props: Record<string, unknown>): TrackSummary {
  return {
    id: "track-m",
    kind: "Video",
    label: "V1",
    enabled: true,
    locked: false,
    muted: false,
    solo: false,
    role: null,
    transient: false,
    layers: [
      {
        id: "layer-m1",
        kind: "Motif",
        label: "Badge",
        t_start_us: 0,
        t_end_us: 2_000_000,
        enabled: true,
        locked: false,
        color_hint: "#000000",
        effects: [],
        params: {
          kind: "Motif",
          motif_id: motifId,
          x: { mode: "Static", value: 0 },
          y: { mode: "Static", value: 0 },
          scale_x: { mode: "Static", value: 1 },
          scale_y: { mode: "Static", value: 1 },
          scale_linked: true,
          rotation_deg: { mode: "Static", value: 0 },
          anchor_x: { mode: "Static", value: 0.5 },
          anchor_y: { mode: "Static", value: 0.5 },
          opacity: { mode: "Static", value: 1 },
          src_in_us: 0,
          props,
        },
      } as LayerSummary,
    ],
  };
}

const DEFAULT_PROPS = {
  title: "Hello",
  bg_color: "#11223344",
  speed: 1,
  count: 50,
  effect: "karaoke",
};

function renderMotifPanel(
  motifId = TEST_MANIFEST.id,
  props: Record<string, unknown> = DEFAULT_PROPS,
) {
  setProjectMotifs([TEST_MANIFEST]);
  render(
    <AttributePanel
      tracks={[motifTrack(motifId, props)]}
      selectedLayerId="layer-m1"
      onMutated={vi.fn().mockResolvedValue(undefined)}
      fpsNum={30}
      fpsDen={1}
      currentTimeUs={1_000_000}
    />,
  );
  return screen.getByRole("region", { name: "Motif" });
}

/// Open a Base UI Select by keyboard, NOT `user.click` — a click on the
/// trigger opens the popup only for the first Select touched in a test file
/// (see ExportSettingsDialog.test.tsx, where the landmine is documented).
async function openSelect(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) {
  trigger.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
}

describe("MotifFields form generation", () => {
  it("renders one field per props_schema entry inside the Props section", () => {
    const section = renderMotifPanel();
    expect(within(section).getByLabelText(/^title$/i)).toBeTruthy();
    expect(within(section).getByLabelText(/^bg.color$/i)).toBeTruthy();
    expect(within(section).getByLabelText(/^speed$/i)).toBeTruthy();
    expect(within(section).getByLabelText(/^count$/i)).toBeTruthy();
    expect(within(section).getByRole("combobox", { name: /^effect$/i })).toBeTruthy();
    // One field row per schema entry — nothing dropped, nothing invented.
    expect(section.querySelectorAll(".prop-field").length).toBe(5);
  });

  it("names why a project Motif cannot render, with no Props section; a catalog not synced yet only says it is loading", () => {
    setProjectMotifs([TEST_MANIFEST], [{ motif_id: "gone", status: "invalid", diagnostic: "index.html is missing" }]);
    const panel = (motifId: string) => render(
      <AttributePanel
        tracks={[motifTrack(motifId, {})]}
        selectedLayerId="layer-m1"
        onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30}
        fpsDen={1}
        currentTimeUs={1_000_000}
      />,
    );
    const view = panel("gone");
    // A localized lead naming the folder; the package error under it as main wrote it.
    expect(screen.getByText("Motifs/gone/ is not a valid Motif")).toBeTruthy();
    expect(screen.getByText("index.html is missing")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Props" })).toBeNull();
    view.unmount();
    panel("not-synced");
    expect(screen.getByText("Loading this Motif…")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Props" })).toBeNull();
    expect(updateLayerParams).not.toHaveBeenCalled();
  });

  it("sends an untrusted Motif's layer to the project trust dialog, where only the user trusts", () => {
    setProjectMotifs([], [{ motif_id: "received", status: "untrusted", diagnostic: "not trusted on this machine", revision: "c".repeat(64) }]);
    render(
      <AttributePanel
        tracks={[motifTrack("received", {})]}
        selectedLayerId="layer-m1"
        onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30}
        fpsDen={1}
        currentTimeUs={1_000_000}
      />,
    );
    expect(screen.getByText("Not trusted on this machine")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Props" })).toBeNull();
    expect(useProjectTrust.getState().open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Trust this project…" }));
    expect(useProjectTrust.getState().open).toBe(true);
    useProjectTrust.setState({ open: false });
  });
});

describe("MotifFields commit contract", () => {
  it("commits a string edit on Enter as one single-key props patch", async () => {
    const user = userEvent.setup();
    const section = renderMotifPanel();
    const input = within(section).getByLabelText(/^title$/i);
    await user.clear(input);
    await user.type(input, "Brand new");
    expect(updateLayerParams).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(updateLayerParams).toHaveBeenCalledWith("layer-m1", {
        kind: "Motif",
        props: { title: "Brand new" },
      }),
    );
    expect(updateLayerParams).toHaveBeenCalledTimes(1);
  });

  it("commits an enum pick immediately as one single-key props patch", async () => {
    const user = userEvent.setup();
    const section = renderMotifPanel();
    await openSelect(user, within(section).getByRole("combobox", { name: /^effect$/i }));
    await user.pointer({
      target: screen.getByRole("option", { name: "typewriter" }),
      keys: "[MouseLeft]",
    });
    await vi.waitFor(() =>
      expect(updateLayerParams).toHaveBeenCalledWith("layer-m1", {
        kind: "Motif",
        props: { effect: "typewriter" },
      }),
    );
    expect(updateLayerParams).toHaveBeenCalledTimes(1);
  });

  it("edits a font slot with a font picker and commits the pick as a one-family stack", async () => {
    fontFamilies.mockResolvedValue(["Example Sans", "Example Serif"]);
    const stack = "'Anton', 'Impact', sans-serif";
    setProjectMotifs([{
      ...TEST_MANIFEST,
      props_schema: { font_headline: { type: "string", default: stack, max_length: 200 } },
    }]);
    render(
      <AttributePanel
        tracks={[motifTrack(TEST_MANIFEST.id, { font_headline: stack })]}
        selectedLayerId="layer-m1"
        onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30}
        fpsDen={1}
        currentTimeUs={1_000_000}
      />,
    );
    const user = userEvent.setup();
    const section = screen.getByRole("region", { name: "Motif" });
    const trigger = within(section).getByRole("combobox", { name: /^font.headline$/i });
    expect(trigger.textContent).toBe("Motif default");
    await openSelect(user, trigger);
    await user.pointer({ target: await screen.findByRole("option", { name: "Example Sans" }), keys: "[MouseLeft]" });
    await vi.waitFor(() =>
      expect(updateLayerParams).toHaveBeenCalledWith("layer-m1", {
        kind: "Motif",
        props: { font_headline: "'Example Sans'" },
      }),
    );
  });

  it("says a number prop's range under its field while the typed value is outside it", async () => {
    const user = userEvent.setup();
    const section = renderMotifPanel();
    const count = within(section).getByLabelText(/^count$/i) as HTMLInputElement;
    await user.clear(count);
    await user.type(count, "150");
    expect(within(section).getByText("Range 0–100")).toBeTruthy();
  });

  it("commits a number edit as one single-key props patch, stepping ≤10-wide ranges by 0.1", async () => {
    const user = userEvent.setup();
    const section = renderMotifPanel();
    // speed spans 0..4 → the small-range heuristic applies: one arrow = +0.1.
    const speed = within(section).getByLabelText(/^speed$/i) as HTMLInputElement;
    await user.click(speed);
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(speed.value).toBe("1.1"));
    await user.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(updateLayerParams).toHaveBeenCalledWith("layer-m1", {
        kind: "Motif",
        props: { speed: 1.1 },
      }),
    );
    // count spans 0..100 → whole steps.
    const count = within(section).getByLabelText(/^count$/i) as HTMLInputElement;
    await user.click(count);
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(count.value).toBe("51"));
    await user.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(updateLayerParams).toHaveBeenCalledWith("layer-m1", {
        kind: "Motif",
        props: { count: 51 },
      }),
    );
    expect(updateLayerParams).toHaveBeenCalledTimes(2);
  });

  it("previews a translucent color through the drag and commits it once, alpha kept", () => {
    const section = renderMotifPanel();
    const swatch = within(section).getByLabelText(/^bg.color$/i);
    expect(swatchHex(swatch)).toBe("#11223344");
    // The drag previews through the overlay; closing the picker is the ONE
    // commit, carrying the LAST value.
    const picker = dragColors(swatch, "#ff0000", "#00ff00");
    expect(motifPreviewProps("layer-m1")).toEqual({ bg_color: "#ff000044" });
    expect(updateLayerParams).not.toHaveBeenCalled();
    fireEvent.keyDown(picker, { key: "Enter" });
    expect(updateLayerParams).toHaveBeenCalledExactlyOnceWith("layer-m1", {
      kind: "Motif",
      props: { bg_color: "#00ff0044" },
    });
  });

  it("falls back to the spec default in the swatch when the prop value is missing", () => {
    const section = renderMotifPanel(TEST_MANIFEST.id, { ...DEFAULT_PROPS, bg_color: undefined });
    const swatch = within(section).getByLabelText(/^bg.color$/i);
    expect(swatchHex(swatch)).toBe("#00000000");
  });
});

describe("MotifFields params-page branch", () => {
  beforeEach(() => {
    // jsdom has no layout; give connected frames the browser's viewport size.
    vi.spyOn(HTMLIFrameElement.prototype, "clientWidth", "get").mockReturnValue(277);
    vi.spyOn(HTMLIFrameElement.prototype, "clientHeight", "get").mockReturnValue(240);
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps the generated form for a motif with no params page", () => {
    const section = renderMotifPanel();
    expect(section.querySelector("iframe")).toBeNull();
    expect(section.querySelectorAll(".prop-field").length).toBe(5);
  });

  it("embeds the motif's own sandboxed page instead of the form when it ships one", async () => {
    setProjectMotifs([{ ...TEST_MANIFEST, has_params_ui: true }]);
    render(
      <AttributePanel
        tracks={[motifTrack(TEST_MANIFEST.id, DEFAULT_PROPS)]}
        selectedLayerId="layer-m1"
        onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30}
        fpsDen={1}
        currentTimeUs={1_000_000}
      />,
    );
    const section = screen.getByRole("region", { name: "Motif" });
    const frame = section.querySelector("iframe")!;
    expect(frame).toBeTruthy();
    // Scripts only — no `allow-same-origin`, so the page can never reach the
    // app's DOM or its cookies.
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    await waitFor(() => expect(frame.getAttribute("src")).toMatch(/^motif:\/\/test-props-motif\/params\.html\?v=\d+$/));
    // The page owns the whole surface — no generated rows beside it.
    expect(section.querySelectorAll(".prop-field").length).toBe(0);
    expect(updateLayerParams).not.toHaveBeenCalled();
  });

  it("busts the page URL when the catalog revision bumps (watcher hot-reload)", async () => {
    setProjectMotifs([{ ...TEST_MANIFEST, has_params_ui: true }]);
    render(
      <AttributePanel
        tracks={[motifTrack(TEST_MANIFEST.id, DEFAULT_PROPS)]}
        selectedLayerId="layer-m1"
        onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30}
        fpsDen={1}
        currentTimeUs={1_000_000}
      />,
    );
    const srcOf = () => screen.getByRole("region", { name: "Motif" }).querySelector("iframe")!.getAttribute("src");
    await waitFor(() => expect(srcOf()).toContain("motif://"));
    const before = srcOf();
    act(() => setProjectMotifs([{ ...TEST_MANIFEST, has_params_ui: true }]));
    expect(srcOf()).not.toBe(before);
  });

  it("opens the app's colour picker for the page, and commits the edit once", async () => {
    const section = renderMotifPanel();
    act(() => setProjectMotifs([{ ...TEST_MANIFEST, has_params_ui: true }]));
    const frame = section.querySelector("iframe")!;
    const ask = () =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            data: { type: "motif:pickColor", key: "bg_color", rect: { x: 10, y: 20, width: 30, height: 20 } },
          }),
        );
      });
    ask();
    const picker = screen.getByRole("dialog", { name: "Bg Color" });
    expect(frame.style.pointerEvents).toBe("none");
    fireEvent.change(hexBox(picker), { target: { value: "#00ff00" } });
    expect(motifPreviewProps("layer-m1")).toEqual({ bg_color: "#00ff0044" });
    expect(updateLayerParams).not.toHaveBeenCalled();

    fireEvent.keyDown(picker, { key: "Enter" });
    expect(updateLayerParams).toHaveBeenCalledExactlyOnceWith("layer-m1", {
      kind: "Motif",
      props: { bg_color: "#00ff0044" },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(frame.style.pointerEvents).toBe("");
    await waitFor(() => expect(motifPreviewProps("layer-m1")).toBeNull());

    // The next press opens a new edit.
    ask();
    expect(screen.getByRole("dialog", { name: "Bg Color" })).toBeTruthy();
  });

  it("defers opaque-origin navigation while the Dockview portal is detached", () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      callbacks.push(cb); return callbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const container = document.createElement("div");
    setProjectMotifs([{ ...TEST_MANIFEST, has_params_ui: true }]);
    const view = render(
      <AttributePanel tracks={[motifTrack(TEST_MANIFEST.id, DEFAULT_PROPS)]}
        selectedLayerId="layer-m1" onMutated={vi.fn().mockResolvedValue(undefined)}
        fpsNum={30} fpsDen={1} currentTimeUs={1_000_000} />,
      { container },
    );
    const frame = container.querySelector("iframe")!;
    try {
      act(() => callbacks.shift()!(0));
      expect(frame.isConnected).toBe(false);
      expect(frame.getAttribute("src")).toBeNull();
      document.body.append(container);
      act(() => callbacks.shift()!(0));
      expect(frame.getAttribute("src")).toContain("motif://test-props-motif/params.html");
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
      expect(updateLayerParams).not.toHaveBeenCalled();
    } finally { view.unmount(); container.remove(); }
  });

});

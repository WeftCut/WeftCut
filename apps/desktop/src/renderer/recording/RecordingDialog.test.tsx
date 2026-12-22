// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import type { RecordingSourcesReply } from "../../shared/recording";

const mocks = vi.hoisted(() => ({
  beginRecording: vi.fn(),
  cancelRecording: vi.fn(),
  closeRecordingPrompt: vi.fn(),
  discardRecording: vi.fn(),
  permissions: vi.fn(),
  sources: vi.fn<() => Promise<RecordingSourcesReply>>(),
  enumerateDevices: vi.fn<() => Promise<Partial<MediaDeviceInfo>[]>>(),
  composition: null as Record<string, unknown> | null,
  playheadUs: 0,
  /** The composition the preview draws; null: the one being edited. */
  previewTarget: null as string | null,
}));

// The composition being edited and the playhead, which the Timeline card reads.
vi.mock("../state/projectStore", () => {
  const state = () => ({
    summary: mocks.composition && { project_id: "p1", name: "Demo", root_id: "root", compositions: { root: mocks.composition } },
  });
  return {
    useProjectStore: Object.assign((select: (s: ReturnType<typeof state>) => unknown) => select(state()), { getState: state }),
    useOpenComposition: () => mocks.composition,
    useGroupOrdinals: () => new Map(),
  };
});
vi.mock("../state/playheadProjection", () => ({ playheadClockUs: () => mocks.playheadUs }));
vi.mock("../state/compositionAnchorStore", async (importActual) => ({
  ...await importActual<typeof import("../state/compositionAnchorStore")>(),
  usePreviewRenderTargetId: () => mocks.previewTarget ?? (mocks.composition?.id as string | undefined) ?? null,
}));

vi.mock("./SourcePreview", () => ({
  SourcePreview: ({ sourceId, camera }: { sourceId: string; camera: boolean }) => (
    <div data-testid="source-preview" data-source={sourceId} data-camera={String(camera)} />
  ),
}));

vi.mock("./MicrophoneLevel", () => ({
  MicrophoneLevel: ({ deviceId }: { deviceId: string }) => (
    <div role="meter" aria-label={i18n.t("recording.mic_level")} data-device={deviceId} aria-valuemin={-60} aria-valuemax={0} aria-valuenow={-24} />
  ),
}));

vi.mock("./recordingStore", async (importActual) => {
  const actual = await importActual<typeof import("./recordingStore")>();
  return {
    ...actual,
    beginRecording: mocks.beginRecording,
    cancelRecording: mocks.cancelRecording,
    closeRecordingPrompt: mocks.closeRecordingPrompt,
    discardRecording: mocks.discardRecording,
  };
});

import { RecordingDialog } from "./RecordingDialog";
import { useRecordingStore } from "./recordingStore";
import { useAppSettingsStore } from "../settings/appSettingsStore";

const setCountdown = (countdown: 0 | 3 | 5) => act(() => useAppSettingsStore.setState((s) => ({
  settings: { ...s.settings, recording: { ...s.settings.recording, countdown } },
})));

const devices = [
  { deviceId: "cam-1", kind: "videoinput", label: "FaceTime Camera" },
  { deviceId: "mic-1", kind: "audioinput", label: "Studio Mic" },
  { deviceId: "mic-2", kind: "audioinput", label: "USB Headset" },
] as const;

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
  localStorage.clear();
  mocks.composition = { id: "root", label: null, ordinal: 0, fps_num: 30, fps_den: 1 };
  mocks.playheadUs = 0;
  mocks.previewTarget = null;
  mocks.beginRecording.mockReset();
  mocks.cancelRecording.mockReset();
  mocks.closeRecordingPrompt.mockReset();
  mocks.discardRecording.mockReset();
  mocks.permissions.mockResolvedValue({ camera: true, microphone: true });
  mocks.sources.mockResolvedValue({
    kind: "sources",
    sources: [
      { id: "screen:1:0", kind: "display", name: "Screen 1", monitor: 1, label: "Main Display", current: true },
      { id: "window:2:0", kind: "window", name: "Notes" },
    ],
  });
  mocks.enumerateDevices.mockResolvedValue([...devices]);

  Object.defineProperty(window, "api", {
    configurable: true,
    value: {
      recording: {
        permissions: mocks.permissions,
        sources: mocks.sources,
      },
      on: vi.fn(() => () => {}),
    },
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      enumerateDevices: mocks.enumerateDevices,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });

  act(() => useRecordingStore.setState({ phase: "choosing", clock: null, sourceName: null, stopShortcut: null }));
});

afterEach(() => {
  cleanup();
  setCountdown(0);
  act(() => useRecordingStore.setState({ phase: "idle", clock: null, sourceName: null, stopShortcut: null }));
});

describe("RecordingDialog", () => {
  it("toggles microphone capture with a switch, mounts the level meter, and preserves the chosen device", async () => {
    render(<RecordingDialog />);
    const micSwitch = await screen.findByRole("switch", { name: "Microphone" });
    const micSelect = screen.getByRole("combobox", { name: "Microphone device" }) as HTMLButtonElement;

    // Both audio toggles start off; the device selector stays disabled until enabled.
    await waitFor(() => expect(micSwitch.getAttribute("aria-disabled")).not.toBe("true"));
    expect(micSwitch.hasAttribute("data-disabled")).toBe(false);
    expect(micSwitch.getAttribute("aria-checked")).toBe("false");
    expect(micSelect.disabled).toBe(true);
    expect(screen.queryByRole("meter")).toBeNull();

    // Turning the switch on enables the selector and starts metering the default microphone.
    fireEvent.click(micSwitch);
    expect(micSwitch.getAttribute("aria-checked")).toBe("true");
    expect(micSelect.disabled).toBe(false);
    expect(screen.getByRole("meter").getAttribute("data-device")).toBe("mic-1");

    // Turning the switch back off drops the meter without clearing the remembered device.
    fireEvent.click(micSwitch);
    expect(screen.queryByRole("meter")).toBeNull();
    expect(micSelect.textContent).toContain("Studio Mic");

    // Turning it on again and starting hands the chosen microphoneId and systemAudio to beginRecording.
    fireEvent.click(micSwitch);
    fireEvent.click(screen.getByRole("switch", { name: "System audio" }));
    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));

    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording).toHaveBeenCalledWith({
      sourceId: "screen:1:0",
      sourceName: "Monitor 1",
      name: "",
      microphoneId: "mic-1",
      systemAudio: true,
    });
  });

  it("records no microphone once its switch is turned off, even with a device remembered", async () => {
    render(<RecordingDialog />);
    const micSwitch = await screen.findByRole("switch", { name: "Microphone" });
    await waitFor(() => expect(micSwitch.getAttribute("aria-disabled")).not.toBe("true"));

    fireEvent.click(micSwitch);
    fireEvent.click(micSwitch);
    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));

    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording.mock.calls[0]![0]).not.toHaveProperty("microphoneId");
  });

  it("hides the system audio switch when a camera source is picked and omits it from the recording", async () => {
    render(<RecordingDialog />);
    const cameraRadio = await screen.findByRole("radio", { name: "FaceTime Camera" });
    const systemSwitch = screen.getByRole("switch", { name: "System audio" });

    // Turn system audio on while a display is selected, then switch to the camera.
    fireEvent.click(systemSwitch);
    expect(systemSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(cameraRadio);
    expect(screen.queryByRole("switch", { name: "System audio" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording).toHaveBeenCalledWith({
      sourceId: null,
      sourceName: "FaceTime Camera",
      name: "",
      cameraId: "cam-1",
      systemAudio: false,
    });
  });

  it("shows camera permission notice inline inside the source list when denied", async () => {
    mocks.permissions.mockResolvedValue({ camera: false, microphone: true });
    render(<RecordingDialog />);

    const list = await screen.findByRole("radiogroup", { name: "Source" });
    await waitFor(() => expect(list.textContent).toContain(i18n.t("recording.camera_denied")));
    // Display recording remains available even when camera access is denied.
    expect((screen.getByRole("button", { name: "Start Recording" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("holds Video off when no screen or camera can be listed, and says why the rest is missing", async () => {
    mocks.permissions.mockResolvedValue({ camera: false, microphone: false });
    mocks.sources.mockResolvedValue({ kind: "error", reason: "permission" });
    mocks.enumerateDevices.mockResolvedValue([]);
    render(<RecordingDialog />);

    await screen.findByText(i18n.t("recording.failure_permission"));
    const list = screen.getByRole("radiogroup", { name: "Source" });
    expect(list.textContent).toContain(i18n.t("recording.camera_denied"));
    const videoSwitch = screen.getByRole("switch", { name: "Video" });
    expect(videoSwitch.getAttribute("aria-checked")).toBe("false");
    expect(videoSwitch.getAttribute("aria-disabled")).toBe("true");
    // Without microphone access there is nothing to record.
    expect((screen.getByRole("button", { name: "Start Recording" }) as HTMLButtonElement).disabled).toBe(true);
    const micSelect = screen.getByRole("combobox", { name: "Microphone device" });
    expect(micSelect.textContent).not.toContain(i18n.t("recording.mic_none"));
  });

  it("opens no camera while the list loads", async () => {
    let answer: (reply: RecordingSourcesReply) => void = () => {};
    mocks.sources.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(<RecordingDialog />);
    await waitFor(() => expect(mocks.enumerateDevices).toHaveBeenCalled());
    // The device list has landed: its camera is known, the screen list is not.
    await act(async () => { await mocks.enumerateDevices.mock.results[0]!.value; });
    expect(screen.queryByTestId("source-preview")).toBeNull();
    await act(async () => answer({ kind: "sources", sources: [] }));
  });

  it("picks nothing, not a camera, when screens cannot be listed", async () => {
    mocks.sources.mockResolvedValue({ kind: "error", reason: "permission" });
    render(<RecordingDialog />);
    await screen.findByText(i18n.t("recording.failure_permission"));
    const camera = await screen.findByRole("radio", { name: "FaceTime Camera" });
    expect(camera.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "Video" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("source-preview")).toBeNull();
    expect((screen.getByRole("button", { name: "Start Recording" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says no display, window or camera was found instead of leaving the list blank", async () => {
    mocks.sources.mockResolvedValue({ kind: "sources", sources: [] });
    mocks.enumerateDevices.mockResolvedValue(devices.filter(d => d.kind === "audioinput"));
    render(<RecordingDialog />);

    const list = await screen.findByRole("radiogroup", { name: "Source" });
    await waitFor(() => expect(list.textContent).toContain(i18n.t("recording.no_video_sources")));
    expect(screen.getByRole("switch", { name: "Video" }).getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect((screen.getByRole("button", { name: "Start Recording" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("records the microphone alone with Video off, holding the microphone on", async () => {
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const videoSwitch = screen.getByRole("switch", { name: "Video" });
    fireEvent.click(videoSwitch);

    const micSwitch = screen.getByRole("switch", { name: "Microphone" });
    await waitFor(() => expect(micSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(micSwitch.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("switch", { name: "System audio" })).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Source" }).hasAttribute("data-disabled")).toBe(true);
    expect(screen.queryByTestId("source-preview")).toBeNull();
    expect(screen.getByText(i18n.t("recording.summary_audio"))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording).toHaveBeenCalledWith({
      sourceId: null,
      sourceName: "Studio Mic",
      name: "",
      audioOnly: true,
      microphoneId: "mic-1",
      systemAudio: false,
    });
  });

  it("brings the picked source back when Video is turned on again", async () => {
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const videoSwitch = screen.getByRole("switch", { name: "Video" });
    fireEvent.click(videoSwitch);
    expect(screen.queryByTestId("source-preview")).toBeNull();
    fireEvent.click(videoSwitch);
    expect(await screen.findByTestId("source-preview")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Microphone" }).getAttribute("aria-checked")).toBe("false");
  });

  it("reads the countdown back after the summary only when Settings → Recording has one", async () => {
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const summary = i18n.t("recording.summary", { size: "Source size", fps: 60, quality: "Medium" });
    expect(screen.getByText(summary)).toBeTruthy();
    expect(screen.queryByText(/countdown/)).toBeNull();

    setCountdown(3);
    expect(screen.getByText(`${summary} · 3 s countdown`)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Video" }));
    expect(screen.getByText(`${i18n.t("recording.summary_audio")} · 3 s countdown`)).toBeTruthy();
  });
});

describe("the Timeline card", () => {
  const placeSwitch = () => screen.getByRole("switch", { name: "Place on timeline" });
  const playSwitch = () => screen.getByRole("switch", { name: "Play timeline while recording" });
  const soundNote = "The timeline's sound will be recorded too.";

  it("starts with both switches off and Play timeline held until Place on timeline is on", async () => {
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    expect(placeSwitch().getAttribute("aria-checked")).toBe("false");
    expect(placeSwitch().hasAttribute("data-disabled")).toBe(false);
    expect(playSwitch().getAttribute("aria-checked")).toBe("false");
    expect(playSwitch().hasAttribute("data-disabled")).toBe(true);

    fireEvent.click(placeSwitch());
    expect(placeSwitch().getAttribute("aria-checked")).toBe("true");
    expect(playSwitch().hasAttribute("data-disabled")).toBe(false);
    fireEvent.click(playSwitch());
    expect(playSwitch().getAttribute("aria-checked")).toBe("true");
    // Remembered for the next opening, in any window.
    expect(localStorage.getItem("weftcut.recording.placeOnTimeline")).toBe("true");
    expect(localStorage.getItem("weftcut.recording.playTimeline")).toBe("true");
  });

  it("holds Play timeline off while the preview draws another timeline, since playback plays what it draws", async () => {
    mocks.previewTarget = "group";
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    localStorage.setItem("weftcut.recording.playTimeline", "true");
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    expect(playSwitch().getAttribute("aria-checked")).toBe("false");
    expect(playSwitch().hasAttribute("data-disabled")).toBe(true);
    expect(playSwitch().closest("[title]")!.getAttribute("title")).toBe("The preview shows another timeline.");
    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording.mock.calls[0]![0]).toMatchObject({ destination: { playTimeline: false } });
  });

  it("cannot place without an open composition, and says why", async () => {
    mocks.composition = null;
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    expect(placeSwitch().getAttribute("aria-checked")).toBe("false");
    expect(placeSwitch().hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByRole("note").textContent).toBe("No timeline is open.");
    expect(screen.queryByRole("group", { name: "Start time on the timeline" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording.mock.calls[0]![0]).not.toHaveProperty("destination");
  });

  it("notes that the timeline's sound is recorded only with Play timeline and System audio both on", async () => {
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    expect(screen.queryByText(soundNote)).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "System audio" }));
    expect(screen.queryByText(soundNote)).toBeNull();
    fireEvent.click(playSwitch());
    expect(screen.getByText(soundNote)).toBeTruthy();
    fireEvent.click(placeSwitch());
    expect(screen.queryByText(soundNote)).toBeNull();
  });

  it("hands over the destination: the composition and the start time, prefilled from the playhead's frame", async () => {
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    // 4 s and a part-frame: the start is the frame the playhead shows.
    mocks.playheadUs = 4_010_000;
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const time = screen.getByRole("group", { name: "Start time on the timeline" });
    expect(Array.from(time.querySelectorAll("input"), (input) => input.value).join(":")).toBe("00:00:04:00");

    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording.mock.calls[0]![0]).toMatchObject({
      destination: { compositionId: "root", compositionName: "Timeline", startUs: 4_000_000, timecode: "00:00:04:00", playTimeline: false },
    });
  });

  it("takes a typed start time, and Playhead puts it back on the playhead", async () => {
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    mocks.playheadUs = 2_000_000;
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const seconds = screen.getByRole("textbox", { name: "seconds" });
    fireEvent.focus(seconds);
    fireEvent.change(seconds, { target: { value: "12" } });
    fireEvent.blur(seconds);
    fireEvent.click(screen.getByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(mocks.beginRecording).toHaveBeenCalledOnce());
    expect(mocks.beginRecording.mock.calls[0]![0]).toMatchObject({ destination: { startUs: 12_000_000, timecode: "00:00:12:00" } });
  });

  it("resets the start time to the playhead", async () => {
    localStorage.setItem("weftcut.recording.placeOnTimeline", "true");
    render(<RecordingDialog />);
    await screen.findByTestId("source-preview");
    const seconds = screen.getByRole("textbox", { name: "seconds" }) as HTMLInputElement;
    fireEvent.change(seconds, { target: { value: "30" } });
    mocks.playheadUs = 7_000_000;
    // A press on the button takes focus from the field first, which commits the typed time.
    act(() => (document.activeElement as HTMLElement).blur());
    expect(seconds.value).toBe("30");
    fireEvent.click(screen.getByRole("button", { name: "Playhead" }));
    expect(seconds.value).toBe("07");
  });
});

describe("Esc during the countdown", () => {
  const counting = () => act(() => useRecordingStore.setState({ phase: "counting", countdown: 3 }));

  it("cancels it from the editor", () => {
    render(<RecordingDialog />);
    counting();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mocks.cancelRecording).toHaveBeenCalledWith("escape");
  });

  it("is left to a field, a menu or a dialog that has focus, or to a listener that already answered it", () => {
    render(
      <>
        <RecordingDialog />
        <input aria-label="Clip name" />
        <div role="menu"><button type="button">Item</button></div>
      </>,
    );
    counting();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Clip name" }), { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Item" }), { key: "Escape" });
    // A status popover answers Escape in the capture phase.
    const answer = (e: KeyboardEvent) => e.preventDefault();
    document.addEventListener("keydown", answer, true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", answer, true);
    expect(mocks.cancelRecording).not.toHaveBeenCalled();
  });

  it("does nothing once the recording runs", () => {
    render(<RecordingDialog />);
    act(() => useRecordingStore.setState({ phase: "recording", countdown: null }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mocks.cancelRecording).not.toHaveBeenCalled();
  });
});

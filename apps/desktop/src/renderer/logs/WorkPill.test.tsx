// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "../i18n";
import type { ComputeJob, ComputeOrigin, ComputePhase, FontCopyProgress } from "../ipc";
import type { AgentActivity } from "../../shared/agent-activity";
import type { ExportJob } from "../../shared/exportJob";
import type { ExportProgress, ExportState } from "../panels/ExportPanel";
import { formatComputeDuration } from "../compute/computeJobView";
import { WorkPill } from "./WorkPill";

vi.mock("@/bridge/events", () => ({ listen: vi.fn(async () => () => {}) }));
const raw = vi.hoisted(() => ({ invokeRaw: vi.fn() }));
vi.mock("@/bridge/ipc", () => ({ invoke: vi.fn().mockResolvedValue(undefined), invokeRaw: raw.invokeRaw }));
// Main's `project-fonts:progress` event, fired by hand.
const fontEvents = vi.hoisted(() => ({ emit: null as null | ((p: FontCopyProgress | null) => void) }));
vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  onFontCopyProgress: (cb: (p: FontCopyProgress | null) => void) => {
    fontEvents.emit = cb;
    return () => {};
  },
}));

let revision = 2_000_000;
const LONG_AGO = new Date(Date.now() - 70_000).toISOString();
const jobFixture = (id: string, phase: ComputePhase, origin: ComputeOrigin = { kind: "user" }): ComputeJob => ({
  job_id: id, tool: "transcribe_clip", layer_id: `layer-${id}`, media_id: "m", window: { t_start_us: 0, t_end_us: 1 },
  phase, phase_since: LONG_AGO, started_at: LONG_AGO, origin, callers: 1, caller_disconnected: false, request_ids: [],
});
const agentCall = (id: string, jobId?: string): AgentActivity => ({
  id, session_id: null, connection_id: null, client: "Claude", tool: "split_layers", kind: "operation",
  started_at: LONG_AGO, ended_at: null, state: "running", duration_ms: null, message: "split_layers",
  affected: [], entity_labels: [], history_ids: [], effect: null, args: {}, error: null,
  ...(jobId ? { compute: { job_id: jobId, phase: { kind: "loading_model" as const }, phase_since: LONG_AGO } } : {}),
});
const publish = async (jobs: ComputeJob[]) => {
  const { receiveComputeJobs } = await import("../compute/computeJobsStore");
  act(() => receiveComputeJobs({ revision: ++revision, jobs }));
};
const setCalls = async (activities: AgentActivity[]) => {
  const { useAgentActivity } = await import("../agent/activityStore");
  act(() => useAgentActivity.setState({ snapshot: { activities } as never }));
};
const startDerivative = async (media_id: string, kind: string) => {
  const { derivativeJobStarted } = await import("../state/derivativeJobsStore");
  act(() => derivativeJobStarted({ media_id, kind }, Date.now() - 70_000));
};
const pill = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-testid="status-bar-work"]');

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await publish([]);
  await setCalls([]);
  const { resetDerivativeJobsForTests } = await import("../state/derivativeJobsStore");
  resetDerivativeJobsForTests();
  const { resetFontCopiesForTests } = await import("./fontCopiesStore");
  resetFontCopiesForTests();
  const { usePackJobStore } = await import("../pack/packJobStore");
  usePackJobStore.setState({ job: null });
  raw.invokeRaw.mockReset();
});

describe("work pill", () => {
  it("is absent with nothing running, names one piece of work, and counts several", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    expect(pill(container)).toBeNull();
    await publish([jobFixture("a", { kind: "inferring", done: 30, total: 100 })]);
    expect(pill(container)!.textContent).toBe("Transcribing");
    expect(pill(container)!.dataset.state).toBe("working");
    expect(pill(container)!.querySelector(".status-bar-spinner")).not.toBeNull();
    await startDerivative("media-1", "proxy");
    await setCalls([agentCall("call-1")]);
    expect(pill(container)!.textContent).toBe("3 in progress");
  });

  it("shows an hourglass, not the spinner, while every piece of work waits", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await publish([jobFixture("a", { kind: "queued", reason: "budget" }), jobFixture("bb", { kind: "queued", reason: "memory" })]);
    expect(pill(container)!.dataset.state).toBe("waiting");
    expect(pill(container)!.textContent).toBe("2 waiting");
    expect(pill(container)!.querySelector(".lucide-hourglass")).not.toBeNull();
    expect(pill(container)!.querySelector(".status-bar-spinner")).toBeNull();
  });

  it("counts an agent call running a clip job once, as that job tagged with the agent", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await publish([jobFixture("j1", { kind: "loading_model" }, { kind: "agent", client: "Claude" })]);
    await setCalls([agentCall("call-1", "j1")]);
    expect(pill(container)!.textContent).toBe("Transcribing");
    act(() => pill(container)!.click());
    const details = container.querySelector<HTMLElement>(".work-pill-details")!;
    expect(details.querySelectorAll('[data-work="compute"]')).toHaveLength(1);
    expect(details.querySelectorAll('[data-work="agent"]')).toHaveLength(0);
    expect(details.querySelector(".work-row-client")!.textContent).toBe("Claude");
  });

  it("opens its details grouped by owner, with Cancel on a clip job; Escape closes them", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await publish([jobFixture("a", { kind: "inferring", done: 1, total: 2 })]);
    await setCalls([agentCall("call-1")]);
    await startDerivative("media-1", "proxy");
    await startDerivative("media-1", "quick_proxy");
    await startDerivative("media-1", "waveform");
    const trigger = pill(container)!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const details = container.querySelector<HTMLElement>(".work-pill-details")!;
    expect([...details.querySelectorAll(".work-group-header")].map((h) => h.textContent))
      .toEqual(["Clip jobs", "Agent", "Derivatives"]);
    expect(details.querySelector('[data-work="compute"] .compute-job-cancel')).not.toBeNull();
    expect(details.querySelector('[data-work="agent"] .work-row-name')!.textContent).toBe("Claude · split_layers");
    // Both proxy variants read as one kind.
    expect(details.querySelector('[data-work="derivatives"] .work-row-detail')!.textContent).toBe("Proxy · Waveform");
    const cancel = details.querySelector<HTMLElement>(".compute-job-cancel")!;
    cancel.focus();
    act(() => { fireEvent.keyDown(cancel, { key: "Escape" }); });
    expect(container.querySelector(".work-pill-details")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("titles no group when it is the only one; its rows and the trigger name the work", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await publish([jobFixture("a", { kind: "inferring", done: 1, total: 2 }), jobFixture("b", { kind: "inferring", done: 1, total: 2 })]);
    act(() => pill(container)!.click());
    const details = container.querySelector<HTMLElement>(".work-pill-details")!;
    expect(details.querySelector(".work-group-header")).toBeNull();
    // Still named for assistive technology.
    expect(screen.getByRole("group").getAttribute("aria-label")).toBe("Clip jobs");
  });

  it("closes a group with its action, titled or not, so a lone group starts with its rows", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await setCalls([agentCall("call-1")]);
    act(() => pill(container)!.click());
    const group = screen.getByRole("group", { name: "Agent" });
    expect(group.querySelector(".work-group-header")).toBeNull();
    expect(group.firstElementChild!.classList).toContain("work-rows");
    expect(group.lastElementChild!.textContent).toBe("Open in Agent panel");

    // Beside another group it gains its title; the action still closes it.
    await publish([jobFixture("a", { kind: "inferring", done: 1, total: 2 })]);
    expect(group.querySelector(".work-group-header")!.textContent).toBe("Agent");
    expect(group.lastElementChild!.textContent).toBe("Open in Agent panel");
  });

  it("opens the agent panel's Activity tab from the agent group, closing the details", async () => {
    const { useAgentActivity } = await import("../agent/activityStore");
    const { registerCommandProvider } = await import("../commands/registry");
    const open = vi.fn();
    const unregister = registerCommandProvider(() => [{ id: "openAgentPanel", run: open } as never]);
    useAgentActivity.setState({ tab: "changes" });
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await setCalls([agentCall("call-1")]);
    act(() => pill(container)!.click());
    act(() => container.querySelector<HTMLElement>(".work-group-link")!.click());
    expect(useAgentActivity.getState().tab).toBe("activity");
    expect(open).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".work-pill-details")).toBeNull();
    unregister();
  });

  it("closes its details with the last piece of work", async () => {
    const { container } = render(<WorkPill />);
    await act(async () => {});
    await publish([jobFixture("a", { kind: "inferring", done: 1, total: 2 })]);
    act(() => pill(container)!.click());
    expect(container.querySelector(".work-pill-details")).not.toBeNull();
    await publish([]);
    expect(pill(container)).toBeNull();
    await publish([jobFixture("b", { kind: "inferring", done: 1, total: 2 })]);
    expect(container.querySelector(".work-pill-details")).toBeNull();
  });

  it("shows a font copy batch from main's progress as one row, then the close's wait, then nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { WORK_SHOW_AFTER_MS } = await import("./workView");
    const { container } = render(<WorkPill />);
    act(() => fontEvents.emit!({ done: 2, total: 6, closing: false }));
    act(() => { vi.advanceTimersByTime(WORK_SHOW_AFTER_MS); });
    expect(pill(container)!.textContent).toBe("Copying fonts 2/6");
    act(() => pill(container)!.click());
    expect(screen.getByRole("group", { name: "Fonts" }).querySelectorAll(".work-row")).toHaveLength(1);

    act(() => fontEvents.emit!({ done: 5, total: 6, closing: true }));
    expect(pill(container)!.textContent).toBe("Copying fonts into the project…");

    act(() => fontEvents.emit!(null));
    expect(pill(container)).toBeNull();
  });
});

describe("a pack in the work pill", () => {
  const MB = 1024 * 1024;
  const packAt = async (done: number, opts: { cancelling?: boolean } = {}) => {
    const { usePackJobStore } = await import("../pack/packJobStore");
    act(() => usePackJobStore.setState({ job: {
      job_id: "pack-1", kind: "pack", file: "Example.wcpk", done, total: 3 * MB, cancelling: opts.cancelling ?? false,
    } }));
  };

  it("shows at once with its percent on the ring, and its row the file, the bytes and Cancel, never a time left", async () => {
    raw.invokeRaw.mockResolvedValue(true);
    const { container } = render(<WorkPill />);
    await packAt(1.5 * MB);
    expect(pill(container)!.textContent).toBe("Packing 50%");
    expect(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("50");
    act(() => pill(container)!.click());
    const row = container.querySelector<HTMLElement>('[data-work="pack"]')!;
    expect(row.textContent).toContain("Example.wcpk");
    expect(row.textContent).toContain("1.5 MB of 3.0 MB");
    expect(row.textContent).not.toMatch(/left|remaining/i);
    fireEvent.click(screen.getByRole("button", { name: "Cancel pack" }));
    expect(raw.invokeRaw).toHaveBeenCalledWith("project_pack_cancel");
  });

  it("drops Cancel once pressed, and goes when main says the run ended", async () => {
    const { container } = render(<WorkPill />);
    await packAt(MB, { cancelling: true });
    act(() => pill(container)!.click());
    expect(container.querySelector('[data-work="pack"]')!.textContent).toContain("Cancelling…");
    expect(screen.queryByRole("button", { name: "Cancel pack" })).toBeNull();
    const { usePackJobStore } = await import("../pack/packJobStore");
    act(() => usePackJobStore.setState({ job: null }));
    expect(pill(container)).toBeNull();
  });
});

describe("background export in the work pill", () => {
  const JOB = { job_id: "j1", filename: "final.mp4", output_path: "/home/u/Videos/final.mp4" } as ExportJob;
  const encoding = (progress: number, opts: { onCancel?: () => void; job?: ExportJob } = {}): ExportState => ({
    kind: "progress",
    background: true,
    job: opts.job ?? JOB,
    progress: { progress, currentTimeUs: 0, frame: 90, fps: 30, speed: 1 } satisfies ExportProgress,
    ...(opts.onCancel ? { onCancel: opts.onCancel } : {}),
  });
  const exportRegion = () => screen.queryByRole("group", { name: "Export" });

  it("shows the percent in a ring at once, with no dialog, leaving the editor usable", async () => {
    render(
      <>
        <button>Play timeline</button>
        <WorkPill backgroundExport={encoding(0.5)} />
      </>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Encoding" }).getAttribute("aria-valuenow")).toBe("50");
    // The ring's value does not leak into the pill's name.
    expect(screen.getByRole("button", { name: "Export 50%" })).toBe(screen.getByTestId("status-bar-work"));
    // jsdom has no hit-testing, so a click on the editor would land whatever
    // the pill rendered: what keeps the editor usable is that nothing makes it
    // inert or hidden, and nothing claims to be modal.
    const editor = screen.getByRole("button", { name: "Play timeline" });
    expect(editor.closest("[inert], [aria-hidden='true']")).toBeNull();
    expect(document.querySelector("[aria-modal='true']")).toBeNull();
  });

  it("spins without a value before frames encode", () => {
    render(<WorkPill backgroundExport={{ kind: "starting", background: true }} />);
    const ring = screen.getByRole("progressbar", { name: "Starting export…" });
    expect(ring.hasAttribute("aria-valuenow")).toBe(false);
  });

  it("leads the label and counts the other work after it", async () => {
    render(<WorkPill backgroundExport={encoding(0.42)} />);
    await publish([jobFixture("a", { kind: "queued", reason: "budget" }), jobFixture("b", { kind: "queued", reason: "memory" })]);
    const trigger = screen.getByTestId("status-bar-work");
    expect(trigger.textContent).toBe("Export 42% · 2 more");
    // A running export is work, not a wait, while everything else queues.
    expect(trigger.dataset.state).toBe("working");
    expect(trigger.querySelector(".lucide-hourglass")).toBeNull();
  });

  it("puts the export group first in the details, and Cancel is only reachable there", async () => {
    const onCancel = vi.fn();
    render(<WorkPill backgroundExport={encoding(0.5, { onCancel })} />);
    await publish([jobFixture("a", { kind: "inferring", done: 1, total: 2 })]);
    expect(screen.queryByRole("button", { name: "Cancel export" })).toBeNull();

    fireEvent.click(screen.getByTestId("status-bar-work"));
    const groups = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(groups).toEqual(["Export", "Clip jobs"]);
    const details = exportRegion()!;
    expect(details.textContent).toContain("final.mp4");
    // Beside another group it is titled, as every group is; the percent stays
    // the trigger's alone.
    expect([...document.querySelectorAll(".work-group-header")].map((h) => h.textContent))
      .toEqual(["Export", "Clip jobs"]);
    expect(details.textContent).not.toContain("50%");
    expect(details.textContent).toContain("30 fps · 1.0×");
    fireEvent.click(screen.getByRole("button", { name: "Cancel export" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  // The rate changes on every progress tick; a live region around it would
  // re-announce each one. Only a phase change is news.
  it("keeps the rate out of the live region, which carries the phase", () => {
    const { rerender } = render(<WorkPill backgroundExport={encoding(0.5)} />);
    fireEvent.click(screen.getByTestId("status-bar-work"));
    const live = () => [...exportRegion()!.querySelectorAll('[role="status"]')].map((el) => el.textContent);
    expect(live()).toEqual(["Encoding"]);
    rerender(<WorkPill backgroundExport={encoding(0.6)} />);
    expect(exportRegion()!.textContent).toContain("30 fps");
    expect(live()).toEqual(["Encoding"]);
  });

  it("leaves a lone export untitled: the trigger right below names it", () => {
    render(<WorkPill backgroundExport={encoding(0.5)} />);
    fireEvent.click(screen.getByTestId("status-bar-work"));
    expect(exportRegion()!.textContent).toContain("final.mp4");
    expect(document.querySelector(".work-group-header")).toBeNull();
  });

  it("offers no cancel once the export is cancelling", () => {
    render(<WorkPill backgroundExport={encoding(0.5, { onCancel: vi.fn(), job: { ...JOB, phase: "cancelling" } })} />);
    fireEvent.click(screen.getByTestId("status-bar-work"));
    expect(exportRegion()!.textContent).toContain("Cancelling export…");
    expect(screen.queryByRole("button", { name: "Cancel export" })).toBeNull();
  });

  it("counts elapsed time from when the export appeared, not from when the details open, per job", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const elapsed = (ms: number) => i18n.t("export.pill_elapsed", { time: formatComputeDuration(i18n.t, ms) });
    const elapsedShown = () => exportRegion()!.querySelector(".work-row-elapsed")!.textContent;
    const { rerender } = render(<WorkPill backgroundExport={encoding(0.1)} />);
    act(() => { vi.advanceTimersByTime(65_000); });
    rerender(<WorkPill backgroundExport={encoding(0.2)} />);

    fireEvent.click(screen.getByTestId("status-bar-work"));
    expect(elapsedShown()).toBe(elapsed(65_000));
    // Closing and opening again keeps the clock.
    fireEvent.click(screen.getByTestId("status-bar-work"));
    fireEvent.click(screen.getByTestId("status-bar-work"));
    expect(elapsedShown()).toBe(elapsed(65_000));

    // A new export starts its own clock.
    rerender(<WorkPill backgroundExport={encoding(0.01, { job: { ...JOB, job_id: "j2" } })} />);
    expect(elapsedShown()).toBe(elapsed(0));
  });

  it("leads with a running screen recording and stops it from its row", async () => {
    const { useRecordingStore } = await import("../recording/recordingStore");
    act(() => useRecordingStore.setState({ phase: "recording", clock: { startedAt: Date.now() - 65_000, pausedAt: null }, sourceName: "Notes" }));
    try {
      await publish([jobFixture("a", { kind: "inferring", done: 30, total: 100 })]);
      const { container } = render(<WorkPill />);
      const trigger = pill(container)!;
      // The recording's time first, the other work counted after it.
      expect(trigger.textContent).toBe(i18n.t("status_bar.work.with_more", { label: "1:05", count: 1 }));
      expect(trigger.querySelector(".recording-dot")).not.toBeNull();

      fireEvent.click(trigger);
      const row = container.querySelector('[data-work="recording"]')!;
      // The row names what is recorded.
      expect(row.querySelector(".work-row-name")!.textContent).toBe("Notes");
      expect([...row.querySelectorAll("button")].map((b) => b.textContent))
        .toEqual([i18n.t("status_bar.work.recording_pause"), i18n.t("status_bar.work.recording_stop")]);
      // Finishing has nothing left to stop.
      act(() => useRecordingStore.setState({ phase: "finishing" }));
      expect(container.querySelector('[data-work="recording"] button')).toBeNull();
      expect(pill(container)!.textContent).toContain(i18n.t("recording.finishing"));
    } finally {
      act(() => useRecordingStore.setState({ phase: "idle", clock: null, sourceName: null }));
    }
  });

  it("says on the recording's row once Play timeline's guard stopped playback, and the recording keeps its controls", async () => {
    const { useRecordingStore } = await import("../recording/recordingStore");
    act(() => useRecordingStore.setState({ phase: "recording", clock: { startedAt: Date.now(), pausedAt: null }, sourceName: "Notes" }));
    try {
      const { container } = render(<WorkPill />);
      fireEvent.click(pill(container)!);
      const guardLine = () => container.querySelector('[data-work="recording"] [role="status"]');
      expect(guardLine()).toBeNull();
      act(() => useRecordingStore.setState({ playbackGuarded: true }));
      expect(guardLine()!.textContent).toBe(i18n.t("recording.playback_guarded"));
      expect([...container.querySelectorAll('[data-work="recording"] button')].map((b) => b.textContent))
        .toEqual([i18n.t("status_bar.work.recording_pause"), i18n.t("status_bar.work.recording_stop")]);
    } finally {
      act(() => useRecordingStore.setState({ phase: "idle", clock: null, sourceName: null, playbackGuarded: false }));
    }
  });

  it("shows a paused recording standing still, with a still light and Resume", async () => {
    const { useRecordingStore } = await import("../recording/recordingStore");
    vi.useFakeTimers();
    const now = Date.now();
    // Recorded 65 s, then paused.
    act(() => useRecordingStore.setState({ phase: "recording", clock: { startedAt: now - 65_000, pausedAt: now }, sourceName: null }));
    try {
      const { container } = render(<WorkPill />);
      const paused = i18n.t("status_bar.work.recording_paused", { time: "1:05" });
      expect(pill(container)!.textContent).toBe(paused);
      expect(pill(container)!.querySelector(".recording-dot")!.getAttribute("data-state")).toBe("paused");
      // Time passing while paused is not recorded time.
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(pill(container)!.textContent).toBe(paused);

      fireEvent.click(pill(container)!);
      const first = container.querySelector('[data-work="recording"] button')!;
      expect(first.textContent).toBe(i18n.t("status_bar.work.recording_resume"));
    } finally {
      act(() => useRecordingStore.setState({ phase: "idle", clock: null, sourceName: null }));
      vi.useRealTimers();
    }
  });

  it("counts down to the start with Cancel in Pause and Stop's place, beside the pill and in its row", async () => {
    const { useRecordingStore } = await import("../recording/recordingStore");
    act(() => useRecordingStore.setState({ phase: "counting", countdown: 3, clock: null, sourceName: "Notes" }));
    try {
      const { container } = render(<WorkPill />);
      const starting = i18n.t("recording.starting_in", { seconds: 3 });
      expect(pill(container)!.textContent).toBe(starting);
      expect(pill(container)!.querySelector(".recording-dot")!.getAttribute("data-state")).toBe("counting");
      const cancelName = i18n.t("recording.cancel_countdown");
      expect(screen.getAllByRole("button", { name: cancelName })).toHaveLength(1);

      fireEvent.click(pill(container)!);
      const row = container.querySelector('[data-work="recording"]')!;
      expect(row.querySelector(".work-row-elapsed")!.textContent).toBe(starting);
      expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual([i18n.t("status_bar.work.recording_cancel")]);
      act(() => useRecordingStore.setState({ countdown: 2 }));
      expect(pill(container)!.textContent).toBe(i18n.t("recording.starting_in", { seconds: 2 }));

      // Once it records, the time and Pause and Stop come back, and no Cancel stays.
      act(() => useRecordingStore.setState({ phase: "recording", countdown: null, clock: { startedAt: Date.now(), pausedAt: null } }));
      expect(screen.queryByRole("button", { name: cancelName })).toBeNull();
      expect([...container.querySelectorAll('[data-work="recording"] button')].map((b) => b.textContent))
        .toEqual([i18n.t("status_bar.work.recording_pause"), i18n.t("status_bar.work.recording_stop")]);
    } finally {
      act(() => useRecordingStore.setState({ phase: "idle", countdown: null, clock: null, sourceName: null }));
    }
  });
});

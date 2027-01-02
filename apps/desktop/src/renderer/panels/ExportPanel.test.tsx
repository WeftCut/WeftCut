// @vitest-environment jsdom
//
// The complete state's action row. Every label must come from the locale
// files — the Play button once used `t(key, { defaultValue })` with a key that
// existed in neither locale, so zh-CN silently showed English; the locale
// switch below is what makes that regression a failing test rather than a
// screenshot someone has to notice.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Pin the OS so the reveal label is deterministic (jsdom classifies as linux).
vi.mock("@/platform", async (importActual) => {
  const actual = await importActual<typeof import("@/platform")>();
  return { ...actual, rendererOS: "mac" };
});

import i18n from "../i18n";
import { ExportPanel, failedState, type ExportState } from "./ExportPanel";
import { DEFAULT_EXPORT_SETTINGS } from "../../shared/exportSettings";
import type { ExportMemoryStep } from "../../shared/exportJob";
import { decodeExportFault, faultDetail, type ExportFault } from "../../shared/exportFault";
import { ALL_EXPORT_FAULTS, EXPORT_FAULT_FIXTURES } from "../../shared/testing/exportFaults";

/// The panel's state for a failure whose lower layer said `raw`, as a
/// runner catch site reports it, in the current language.
const failure = (raw: string) => failedState(i18n.t, decodeExportFault(raw));

const OUTPUT = "C:/Users/me/Videos/final.mp4";
const COMPLETE: ExportState = {
  kind: "complete",
  payload: { outputPath: OUTPUT, durationUs: 6_000_000 },
};

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/// The fixed footer. Scoped because the dialog's ✕ is
/// also labelled "Close" — "关闭" in zh-CN, the same word as Dismiss there.
function actions() {
  const row = document.querySelector(".export-actions");
  if (!row) throw new Error("no .export-actions row rendered");
  return within(row as HTMLElement);
}

// The folded technical details say each kind in one sentence of the UI
// language, then the lower layer's words unchanged.
describe("every export fault's sentence", () => {
  const CJK = /[㐀-鿿]/;
  for (const fault of ALL_EXPORT_FAULTS) {
    const label = `${fault.error} ${JSON.stringify(fault).slice(0, 80)}`;
    it(`${label}: one in each UI language`, () => {
      const bare = { ...fault, detail: undefined } as unknown as ExportFault;
      const en = faultDetail(i18n.getFixedT("en-US"), bare);
      const zh = faultDetail(i18n.getFixedT("zh-CN"), bare);
      for (const text of [en, zh]) expect(text, label).not.toMatch(/\b(export|export_dialog|preview|audio_fx)\.[a-z_.]+/);
      expect(zh, label).toMatch(CJK);
      expect(en, label).not.toMatch(CJK);
      const withWords = { ...fault, detail: "ffmpeg exited 1" } as unknown as ExportFault;
      expect(faultDetail(i18n.getFixedT("zh-CN"), withWords), label).toBe(`${zh}\nffmpeg exited 1`);
    });
  }
});

// The start gate refuses several faults at once (ADR 0192 §3): the panel
// keeps the first's generic headline and says every one in the details.
it("faults refused together keep the generic headline and are each said in the folded details", async () => {
  const faults = [EXPORT_FAULT_FIXTURES.NoMaterial[0]!, EXPORT_FAULT_FIXTURES.MediaUnavailable[0]!] as const;
  render(<ExportPanel state={failedState(i18n.t, faults)} onClose={vi.fn()} />);
  expect(screen.getByRole("alert").textContent).toMatch(/Check the technical details/);
  expect(document.querySelector(".export-error-details")?.hasAttribute("open")).toBe(false);
  await userEvent.click(screen.getByText("Technical details"));
  expect(document.querySelector(".export-error-details pre")?.textContent).toBe(faults.map(f => faultDetail(i18n.t, f)).join("\n"));
});

describe("ExportPanel complete state", () => {
  it("labels Reveal, Play and Dismiss from the en-US locale", () => {
    render(
      <ExportPanel state={COMPLETE} onClose={vi.fn()} onPlay={vi.fn()} onReveal={vi.fn()} />,
    );

    expect(actions().getByRole("button", { name: "Reveal in Finder" })).toBeTruthy();
    expect(actions().getByRole("button", { name: "Play" })).toBeTruthy();
    expect(actions().getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("labels the same three buttons in zh-CN — no English fallback", async () => {
    await i18n.changeLanguage("zh-CN");
    render(
      <ExportPanel state={COMPLETE} onClose={vi.fn()} onPlay={vi.fn()} onReveal={vi.fn()} />,
    );

    expect(actions().getByRole("button", { name: "在 Finder 中显示" })).toBeTruthy();
    expect(actions().getByRole("button", { name: "播放" })).toBeTruthy();
    expect(actions().getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(actions().queryByRole("button", { name: "Play" })).toBeNull();
  });

  it("hands the exported path to onReveal and onPlay", async () => {
    const onReveal = vi.fn();
    const onPlay = vi.fn();
    render(<ExportPanel state={COMPLETE} onClose={vi.fn()} onPlay={onPlay} onReveal={onReveal} />);

    await userEvent.click(actions().getByRole("button", { name: "Reveal in Finder" }));
    await userEvent.click(actions().getByRole("button", { name: "Play" }));

    expect(onReveal).toHaveBeenCalledWith(OUTPUT);
    expect(onPlay).toHaveBeenCalledWith(OUTPUT);
  });

  it("offers only Dismiss when no reveal / play handlers are wired", () => {
    render(<ExportPanel state={COMPLETE} onClose={vi.fn()} />);

    expect(actions().getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(actions().queryByRole("button", { name: "Reveal in Finder" })).toBeNull();
    expect(actions().queryByRole("button", { name: "Play" })).toBeNull();
  });

  it("shows no action row at all while the export is still encoding", () => {
    render(
      <ExportPanel
        state={{ kind: "progress", progress: { progress: 0.5, currentTimeUs: 0, frame: 90, fps: 30, speed: 1 } }}
        onClose={vi.fn()}
        onPlay={vi.fn()}
        onReveal={vi.fn()}
      />,
    );

    expect(document.querySelector(".export-actions")).toBeNull();
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
  });
});

it("keeps a recoverable export modal and offers translated retry and discard actions", async () => {
  await i18n.changeLanguage("zh-CN");
  const onRetry = vi.fn(async () => {}), onDiscard = vi.fn(async () => {}), onClose = vi.fn();
  render(<ExportPanel state={{ ...failure("Resources are busy"), onRetry, onDiscard }} onClose={onClose} />);
  expect(screen.getByText(/无需重新编码/)).toBeTruthy();
  expect(actions().queryByRole("button", { name: "关闭" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.click(actions().getByRole("button", { name: "重试完成导出" }));
  expect(onRetry).toHaveBeenCalledOnce();
  await userEvent.click(actions().getByRole("button", { name: "放弃导出" }));
  expect(onDiscard).toHaveBeenCalledOnce();
});

it("only renames a retry when the user chooses to edit the filename", async () => {
  const onRetry = vi.fn(async () => {});
  render(<ExportPanel state={{
    ...failure("Output already exists"), onRetry,
    job: { job_id: "retry", state: "awaiting_retry", filename: "final.mp4", output_path: OUTPUT,
      settings: DEFAULT_EXPORT_SETTINGS, range: { startUs: 0, endUs: 6_000_000 }, agent: false },
  }} onClose={vi.fn()} />);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText("Export settings")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Change filename" }));
  const input = screen.getByRole("textbox", { name: "New filename" });
  await userEvent.clear(input);
  expect(actions().getByRole("button", { name: "Retry finishing export" }).hasAttribute("disabled")).toBe(true);
  await userEvent.type(input, "new-name.mp4");
  await userEvent.click(actions().getByRole("button", { name: "Retry finishing export" }));
  expect(onRetry).toHaveBeenLastCalledWith("new-name.mp4");
  await userEvent.click(screen.getByRole("button", { name: "Keep original filename" }));
  await userEvent.click(actions().getByRole("button", { name: "Retry finishing export" }));
  expect(onRetry).toHaveBeenLastCalledWith(undefined);
});

it("shows the actual published filename and keeps finishing work indeterminate", () => {
  const { rerender } = render(<ExportPanel state={{ kind: "finalizing", step: "audio" }} onClose={vi.fn()} />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
  expect(screen.getByText("Rendering audio…")).toBeTruthy();
  rerender(<ExportPanel state={{ ...COMPLETE, job: {
    job_id: "done", state: "completed", filename: "request.mp4", output_path: "C:/request.mp4",
    settings: DEFAULT_EXPORT_SETTINGS, range: { startUs: 0, endUs: 6_000_000 }, agent: false,
  } }} onClose={vi.fn()} />);
  expect(screen.getByText("final.mp4")).toBeTruthy();
  expect(screen.queryByText("request.mp4")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("shows cancellation while cleanup drains, with no retry or repeated cancel action", () => {
  const onClose = vi.fn();
  render(<ExportPanel state={{ ...failure("Output is busy"), onRetry: vi.fn(), onDiscard: vi.fn(),
    job: { job_id: "cancel", state: "awaiting_retry", phase: "cancelling", filename: "final.mp4", output_path: OUTPUT,
      settings: DEFAULT_EXPORT_SETTINGS, range: { startUs: 0, endUs: 6_000_000 }, agent: false },
  }} onClose={onClose} />);
  expect(screen.getByRole("status").textContent).toBe("Cancelling export…");
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
});

describe("ExportPanel stalled encoder", () => {
  // The native sink's text when its watchdog stopped the encoder.
  const STALLED = "ffmpeg stdin: ffmpeg-stalled: ffmpeg made no progress for 400 s and was stopped";

  it("says the encoder stopped responding and points at the software encoder", async () => {
    render(<ExportPanel state={failure(STALLED)} onClose={vi.fn()} />);
    expect(screen.getByText("The encoder stopped responding, so the export was stopped.")).toBeTruthy();
    expect(screen.getByText(/set Video encoder to Software on the Video tab/)).toBeTruthy();
    expect(screen.queryByText(/Check the technical details/)).toBeNull();
    await userEvent.click(screen.getByText("Technical details"));
    expect(document.querySelector(".export-error-details pre")?.textContent).toBe(`The encoder failed while exporting.\n${STALLED}`);
  });

  it("says the same in zh-CN", async () => {
    await i18n.changeLanguage("zh-CN");
    render(<ExportPanel state={failure(`native encoder finish: ffmpeg wait: ${STALLED.slice(14)}`)} onClose={vi.fn()} />);
    expect(screen.getByText("编码器停止响应，导出已停止。")).toBeTruthy();
    expect(screen.getByText(/“视频”页将“视频编码器”设为“软件”/)).toBeTruthy();
  });

  it("keeps the finalization retry hint when only finishing is retried", () => {
    render(<ExportPanel state={{ ...failure(`ffmpeg mux: ${STALLED.slice(14)}`), onRetry: vi.fn(async () => {}) }} onClose={vi.fn()} />);
    expect(screen.getByText("The encoder stopped responding, so the export was stopped.")).toBeTruthy();
    expect(screen.getByText(/Retry finishing the export without encoding again/)).toBeTruthy();
    expect(screen.queryByText(/set Video encoder to Software/)).toBeNull();
  });

  it("leaves other failures with the generic hint", () => {
    render(<ExportPanel state={failure("ffmpeg exited 1")} onClose={vi.fn()} />);
    expect(screen.queryByText(/encoder stopped responding/)).toBeNull();
    expect(screen.getByText(/Check the technical details/)).toBeTruthy();
  });
});

describe("ExportPanel resource refusal", () => {
  // The admission's refusal as it crosses IPC: its reason picks the headline,
  // and every one offers the Performance settings.
  const refusal = (reason: string) => `Error invoking remote method 'resources:plan-export': Error: resource-capacity-exceeded: {"availableMiB":372,"kind":"blocked","reason":"${reason}","requestedMiB":414,"revision":3,"workMiB":512}`;

  it.each([
    ["budget-too-small", /needs more working memory than the current target allows/],
    ["pressure", /Available memory is low/],
    ["host-pressure", /Available memory is low/],
    ["busy", /aren't enough resources available to finish exporting/],
  ])("leads a %s refusal with its own headline and offers the settings", (reason, headline) => {
    render(<ExportPanel state={failure(refusal(reason))} onClose={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(headline);
    expect(actions().getByRole("button", { name: "Open settings" })).toBeTruthy();
  });
  it("keeps the generic headline for one claim over the allowance: no smaller plan was tried", () => {
    const over = "Error invoking remote method 'resources:acquire': Error: resource-capacity-exceeded: Requested 6615 MiB working memory exceeds the 4505 MiB allowance; raise the Memory target in Settings › Performance";
    render(<ExportPanel state={failure(over)} onClose={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/aren't enough resources available to finish exporting/);
    expect(actions().getByRole("button", { name: "Open settings" })).toBeTruthy();
  });
  // The export did not fit the host alone (ADR 0206): no Performance
  // setting helps, so the settings button is not offered.
  it("says the computer is short of memory and offers no settings for a refusal alone", () => {
    const alone = `Error invoking remote method 'resources:plan-export': Error: resource-capacity-exceeded: {"alone":true,"availableMiB":1200,"kind":"blocked","reason":"budget-too-small","requestedMiB":2600,"revision":3,"workMiB":512}`;
    render(<ExportPanel state={failure(alone)} onClose={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/doesn't have enough free memory for this export/);
    expect(actions().queryByRole("button", { name: "Open settings" })).toBeNull();
    expect(actions().getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });
});

// The steps admission took to fit the export (ADR 0206) are said while it
// runs, each in its own line. The finished export keeps the one that changed
// the file.
describe("ExportPanel memory steps", () => {
  const job = (memory_steps?: ExportMemoryStep[]) =>
    ({ job_id: "j", state: "running", phase: "encoding", filename: "final.mp4", output_path: OUTPUT, settings: DEFAULT_EXPORT_SETTINGS, memory_steps }) as unknown as NonNullable<ExportState["job"]>;
  const running = (steps?: ExportMemoryStep[]): ExportState =>
    ({ kind: "progress", progress: { progress: 0.5, currentTimeUs: 0, frame: 90, fps: 30, speed: 1 }, job: job(steps) });

  it.each([
    [["alone"], [/Preview stays paused/], [/Encoding with less memory/]],
    [["low_memory_encoder"], [/Encoding with less memory/], [/Preview stays paused/]],
    [["alone", "low_memory_encoder"], [/Preview stays paused/, /Encoding with less memory/], []],
    [undefined, [], [/Preview stays paused/, /Encoding with less memory/]],
  ] as [ExportMemoryStep[] | undefined, RegExp[], RegExp[]][])("a job that ran %j says exactly those steps", (steps, said, unsaid) => {
    render(<ExportPanel state={running(steps)} onClose={vi.fn()} />);
    for (const line of said) expect(screen.getByText(line)).toBeTruthy();
    for (const line of unsaid) expect(screen.queryByText(line)).toBeNull();
  });
  it("the finished export says how the file was encoded, not that preview was paused", () => {
    render(<ExportPanel state={{ ...COMPLETE, job: job(["alone", "low_memory_encoder"]) }} onClose={vi.fn()} />);
    expect(screen.getByText(/Encoded with less memory/)).toBeTruthy();
    expect(screen.queryByText(/Preview stays paused/)).toBeNull();
    expect(screen.queryByText(/Encoding with less memory/)).toBeNull();
  });
  it("says it in zh-CN too", async () => {
    await i18n.changeLanguage("zh-CN");
    render(<ExportPanel state={{ ...COMPLETE, job: job(["low_memory_encoder"]) }} onClose={vi.fn()} />);
    expect(screen.getByText(/已以低内存方式编码/)).toBeTruthy();
  });
});

// "Retry with software encoding" (ADR 0192 §4): only where software is the
// one encoder left to try, and it reruns the failed job itself.
describe("ExportPanel software retry", () => {
  const [HARDWARE, , HARDWARE_STALLED] = EXPORT_FAULT_FIXTURES.EncoderFailed;
  const RETRY = "Retry with software encoding";
  /// The panel of job `hw`, failed (or in `state`) with `fault` under `hwAccel`.
  const failedJob = (fault: ExportFault, hwAccel: "auto" | "software" = "auto", state: "failed" | "rendering" = "failed"): Extract<ExportState, { kind: "error" }> => ({
    ...failedState(i18n.t, fault),
    job: { job_id: "hw", state, filename: "final.mp4", output_path: OUTPUT, settings: { ...DEFAULT_EXPORT_SETTINGS, hwAccel },
      range: { startUs: 0, endUs: 6_000_000 }, agent: false },
  });

  it.each(["start", "encode", "finish", "stalled"] as const)("offers it for a hardware encoder that failed at %s under auto; a click reruns that job once", async (stage) => {
    const onRetrySoftware = vi.fn(async (_jobId: string) => {});
    render(<ExportPanel state={failedJob({ ...HARDWARE!, stage })} onClose={vi.fn()} onRetrySoftware={onRetrySoftware} />);
    await userEvent.click(actions().getByRole("button", { name: RETRY }));
    expect(onRetrySoftware).toHaveBeenCalledExactlyOnceWith("hw");
    // The panel keeps its look: the generic or stall headline, details folded.
    expect(screen.getByRole("alert").textContent).toMatch(stage === "stalled" ? /encoder stopped responding/ : /Check the technical details/);
    expect(document.querySelector(".export-error-details")?.hasAttribute("open")).toBe(false);
  });

  it("keeps the stall hint beside the button that carries it out", () => {
    render(<ExportPanel state={failedJob(HARDWARE_STALLED!)} onClose={vi.fn()} onRetrySoftware={vi.fn()} />);
    expect(screen.getByText(/set Video encoder to Software on the Video tab/)).toBeTruthy();
    expect(actions().getByRole("button", { name: RETRY })).toBeTruthy();
  });

  it("is named in zh-CN too", async () => {
    await i18n.changeLanguage("zh-CN");
    render(<ExportPanel state={failedJob(HARDWARE!)} onClose={vi.fn()} onRetrySoftware={vi.fn()} />);
    expect(actions().getByRole("button", { name: "使用软件编码重试" })).toBeTruthy();
  });

  it("never offers it where software is not what is left: every other fault, WebCodecs, a software setting, a job still running, a finishing retry", () => {
    const others = ALL_EXPORT_FAULTS.filter(f => !(f.error === "EncoderFailed" && f.encoder?.hardware));
    expect(others.map(f => f.error)).toEqual(expect.arrayContaining(["DiskFull", "EncoderUnavailable", "EncoderFailed"]));
    const cases: Array<[string, ExportState]> = [
      ...others.map((f): [string, ExportState] => [JSON.stringify(f).slice(0, 80), failedJob(f)]),
      ["WebCodecs", failedJob({ ...HARDWARE!, encoder: { engine: "webcodecs", name: null, hardware: null } })],
      ["hw_accel software", failedJob(HARDWARE!, "software")],
      ["still rendering", failedJob(HARDWARE!, "auto", "rendering")],
      ["finishing retry", { ...failedJob(HARDWARE!), onRetry: vi.fn(async () => {}), onDiscard: vi.fn(async () => {}) }],
      ["no job", failedState(i18n.t, HARDWARE!)],
    ];
    for (const [label, state] of cases) {
      const { unmount } = render(<ExportPanel state={state} onClose={vi.fn()} onRetrySoftware={vi.fn()} />);
      expect(screen.queryByRole("button", { name: RETRY }), label).toBeNull();
      unmount();
    }
  });
});

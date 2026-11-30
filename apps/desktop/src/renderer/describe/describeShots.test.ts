// The sweep's three properties, none of which a Panel render can drive: the
// runs go out one at a time, the pass stops at the first refusal, and the stop
// button takes effect after the shot in flight.
//
// Serial-ness is the one worth a test of its own. `runDescribe` already refuses
// a second concurrent run, so a `Promise.all` version of this would not fail
// loudly — it would silently describe the first shot and drop the rest.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  describeClip: vi.fn(),
  getMediaDescription: vi.fn(),
  logEmit: vi.fn(),
}));

vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  ...mocks,
}));

import i18n from "../i18n";
import {
  cancelDescribeShots,
  describeOneShot,
  describeShotRows,
  type DescribableShot,
} from "./describeShots";
import {
  resetDescriptionsStore,
  setDescribeError,
  useDescriptionsStore,
} from "./descriptionsStore";
import { ComputeCancelledError } from "../ipc";
import { runDescribe } from "./describeRun";

function getDescriptionSegments(mediaId: string, purpose: "clip" | "shot" = "clip") {
  const state = useDescriptionsStore.getState();
  const content = (purpose === "clip" ? state.contents : state.shotContents).get(mediaId);
  return content === undefined ? undefined : content?.segments ?? null;
}

const SUBJECT = { layerId: "l-1", mediaId: "m-1", clipName: "reel.mp4" };

/// Shot `n`, one second long, on a clip whose source window starts at the
/// timeline's own zero — so the two clocks coincide and the assertions are
/// about the sweep rather than about a projection `shotRows` already pins.
function shot(index: number): DescribableShot {
  const start = index * 1_000_000;
  return {
    index,
    srcStartUs: start,
    srcEndUs: start + 1_000_000,
  };
}

function answer(text: string) {
  return { backend: "qwen3_vl", model: "Qwen3VL-4B", segments: [{ src_start_us: 0, src_end_us: 1_000_000, text, tags: [] }] };
}

describe("describeShotRows", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en-US");
    mocks.describeClip.mockReset().mockResolvedValue(answer("a hallway"));
    mocks.getMediaDescription.mockReset().mockResolvedValue(null);
    mocks.logEmit.mockReset().mockResolvedValue(undefined);
    resetDescriptionsStore();
  });
  afterEach(resetDescriptionsStore);

  it("runs one shot at a time, in order", async () => {
    // Each call resolves only once the next tick runs, and every call records
    // how many were in flight when it started. Anything but a run of 1s means
    // two spawns of a 2.5 GB local model were contending.
    let live = 0;
    const peak: number[] = [];
    mocks.describeClip.mockImplementation(async () => {
      live += 1;
      peak.push(live);
      await Promise.resolve();
      live -= 1;
      return answer("a hallway");
    });
    await describeShotRows([shot(0), shot(1), shot(2)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(3);
    expect(peak).toEqual([1, 1, 1]);
    expect(mocks.describeClip.mock.calls.map((c) => c[0].srcStartUs)).toEqual([
      0, 1_000_000, 2_000_000,
    ]);
  });

  // The failures this path has are properties of the SETUP, not of a shot: run
  // two of thirty would fail for the same reason as run one, and the reviewer
  // would have to read the same sentence thirty times to find out.
  it("stops at the first refusal and keeps its sentence", async () => {
    mocks.describeClip
      .mockResolvedValueOnce(answer("a hallway"))
      .mockRejectedValueOnce(new Error("no video-understanding backend available"));
    await describeShotRows([shot(0), shot(1), shot(2)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(2);
    expect(useDescriptionsStore.getState().errors.shot).toContain(
      "no video-understanding backend available",
    );
    // The prose the first run landed stays — a stopped sweep is not a rollback.
    expect(getDescriptionSegments("m-1", "shot")).toHaveLength(1);
  });

  it("reports progress and clears it when the pass ends", async () => {
    const seen: Array<{ done: number; total: number } | null> = [];
    mocks.describeClip.mockImplementation(async () => {
      seen.push(useDescriptionsStore.getState().batch);
      return answer("a hallway");
    });
    await describeShotRows([shot(0), shot(1)], SUBJECT);
    // `done` counts FINISHED runs, so the first one sees 0 of 2.
    expect(seen).toEqual([
      { done: 0, total: 2 },
      { done: 1, total: 2 },
    ]);
    expect(useDescriptionsStore.getState().batch).toBeNull();
  });

  // The stop takes effect AFTER the shot in flight: the model run is a child
  // process with no cancel on the wire, so abandoning it would leave the engine
  // running and the row it answers for blank.
  it("stops after the shot in flight when cancelled", async () => {
    mocks.describeClip.mockImplementation(async () => {
      cancelDescribeShots();
      return answer("a hallway");
    });
    await describeShotRows([shot(0), shot(1), shot(2)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(1);
    expect(useDescriptionsStore.getState().batch).toBeNull();
  });

  it("stops a sweep when a shot's job is cancelled", async () => {
    mocks.describeClip
      .mockResolvedValueOnce(answer("a hallway"))
      .mockRejectedValueOnce(new ComputeCancelledError("job-4"));
    await describeShotRows([shot(0), shot(1), shot(2)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(2);
    expect(useDescriptionsStore.getState().batch).toBeNull();
  });

  // A cancel that outlived its sweep would silently kill the next one's first
  // shot — which is why the request is cleared on the way out AND on the way in.
  it("does not carry a cancel into the next pass", async () => {
    mocks.describeClip.mockImplementationOnce(async () => {
      cancelDescribeShots();
      return answer("a hallway");
    });
    await describeShotRows([shot(0), shot(1)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(1);
    await describeShotRows([shot(0), shot(1)], SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledTimes(3);
  });

  it("refuses a second pass while one is running", async () => {
    const second: Promise<void>[] = [];
    mocks.describeClip.mockImplementationOnce(async () => {
      second.push(describeShotRows([shot(5)], SUBJECT));
      return answer("a hallway");
    });
    await describeShotRows([shot(0)], SUBJECT);
    await Promise.all(second);
    expect(mocks.describeClip).toHaveBeenCalledTimes(1);
  });

  it("does nothing when handed no shots", async () => {
    await describeShotRows([], SUBJECT);
    expect(mocks.describeClip).not.toHaveBeenCalled();
    expect(useDescriptionsStore.getState().batch).toBeNull();
  });
});

describe("describeOneShot", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en-US");
    mocks.describeClip.mockReset().mockResolvedValue(answer("a hallway"));
    mocks.getMediaDescription.mockReset().mockResolvedValue(null);
    mocks.logEmit.mockReset().mockResolvedValue(undefined);
    resetDescriptionsStore();
  });
  afterEach(resetDescriptionsStore);

  it("keeps a shot run from replacing the clip content cache", async () => {
    await runDescribe({ ...SUBJECT, purpose: "clip", srcStartUs: 0, srcEndUs: 1_000_000, wholeLayer: true, label: "clip" });
    const clipSegments = getDescriptionSegments("m-1");
    mocks.describeClip.mockResolvedValue(answer("a close-up"));
    await describeOneShot(shot(0), SUBJECT);
    expect(getDescriptionSegments("m-1")).toEqual(clipSegments);
    expect(mocks.describeClip.mock.calls[1]?.[0].purpose).toBe("shot");
    expect(getDescriptionSegments("m-1", "shot")?.[0]?.text).toBe("a close-up");
    expect(mocks.getMediaDescription).toHaveBeenLastCalledWith("m-1", "shot");
    mocks.describeClip.mockResolvedValue(answer("new clip content"));
    await runDescribe({ ...SUBJECT, purpose: "clip", srcStartUs: 0, srcEndUs: 1_000_000, wholeLayer: true, label: "clip" });
    expect(getDescriptionSegments("m-1", "shot")?.[0]?.text).toBe("a close-up");
  });

  it("a failed clip run does not replace or clear a shot error", async () => {
    setDescribeError("shot", "shot failure");
    mocks.describeClip.mockRejectedValue(new Error("clip failure"));
    await runDescribe({ ...SUBJECT, purpose: "clip", srcStartUs: 0, srcEndUs: 1_000_000, wholeLayer: true, label: "clip" });
    expect(useDescriptionsStore.getState().errors).toEqual({ clip: expect.stringContaining("clip failure"), shot: "shot failure" });
    mocks.describeClip.mockResolvedValue(answer("shot content"));
    await describeOneShot(shot(0), SUBJECT);
    expect(useDescriptionsStore.getState().errors).toEqual({ clip: expect.stringContaining("clip failure"), shot: "" });
  });

  // The window is the ONLY thing a run states. Sampling, focus and language are
  // main's to inject from Settings → Video understanding, so a renderer that
  // sent any of them would be a second statement of a setting it does not own —
  // and the two surfaces could then disagree about which view was written.
  it("sends the window and no view parameters", async () => {
    await describeOneShot(shot(2), SUBJECT);
    expect(mocks.describeClip).toHaveBeenCalledWith({
      layerId: "l-1",
      purpose: "shot",
      srcStartUs: 2_000_000,
      srcEndUs: 3_000_000,
      // The call's job tag (ADR 0121) — host plumbing, not a view parameter.
      requestId: expect.any(String),
    });
  });

  it("names the shot in the log rows", async () => {
    await describeOneShot(shot(2), SUBJECT);
    expect(mocks.logEmit.mock.calls[0]?.[0]).toMatchObject({
      i18n_key: "log.describe_started",
      i18n_args: { clip: "reel.mp4 · shot 3" },
    });
  });

  it("answers the refusal's own sentence", async () => {
    mocks.describeClip.mockRejectedValue(new Error("layer l-1 not found"));
    expect(await describeOneShot(shot(0), SUBJECT)).toContain("layer l-1 not found");
  });

  // ADR 0121: a cancelled job is not a failure — no error in the Panel's
  // slot, an info row that closes the op Ok, and the run is over.
  it("logs a cancelled job as a cancel, not a failure", async () => {
    mocks.describeClip.mockImplementation(async (args: { requestId?: string }) => {
      expect(useDescriptionsStore.getState().describing?.requestId).toBe(args.requestId);
      throw new ComputeCancelledError("job-3");
    });
    expect(await describeOneShot(shot(0), SUBJECT)).toBe("");
    const rows = mocks.logEmit.mock.calls.map((c) => c[0]);
    expect(rows.at(-1)).toMatchObject({
      level: "info",
      i18n_key: "log.describe_cancelled",
      details: { job_id: "job-3" },
      op_id: rows[0].op_id,
      op_state: { state: "Ok" },
    });
    expect(useDescriptionsStore.getState().errors.shot).toBe("");
    expect(useDescriptionsStore.getState().describing).toBeNull();
  });
});

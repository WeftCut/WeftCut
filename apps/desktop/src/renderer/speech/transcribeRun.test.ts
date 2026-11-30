import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { computeRefusalSummary } from "../compute/computeRefusalMessage";

const mocks = vi.hoisted(() => ({
  transcribeClip: vi.fn(),
  applyTranscripts: vi.fn(),
  logEmit: vi.fn(),
}));

vi.mock("../ipc", async (importActual) => {
  const actual = await importActual<typeof import("../ipc")>();
  return {
    ...actual,
    transcribeClip: mocks.transcribeClip,
    applyTranscripts: mocks.applyTranscripts,
    logEmit: mocks.logEmit,
  };
});

import { runTranscribe, setTranscribing, useTranscribeRunStore } from "./transcribeRun";
import { ComputeCancelledError } from "../ipc";
import { receiveComputeJobs } from "../compute/computeJobsStore";

/// One transcript envelope, forwarded intact so word timing is not discarded.
function transcript(cues = 3, over: { backend?: string; language?: string } = {}) {
  return {
    backend: over.backend ?? "openai",
    segments: Array.from({ length: cues }, (_, i) => ({
      t_start_us: i * 1_000_000,
      t_end_us: (i + 1) * 1_000_000,
      text: `line ${i}`,
      words: [],
    })),
    language: over.language ?? "en",
    word_timing: "interpolated_from_cue" as const,
  };
}

/// The shape an IPC rejection actually reaches the renderer in: Electron wraps
/// the main-side message in its own prose, and the actionable half is inside.
function ipcError(message: string): Error {
  return new Error(
    `Error invoking remote method 'backend:invoke': Error: ${message}`,
  );
}

const CLIPS = [
  { layerId: "l-1", label: "interview.mov" },
  { layerId: "l-2", label: "broll.mov" },
  { layerId: "l-3", label: "vo.wav" },
];

describe("runTranscribe", () => {
  const reveal = vi.fn();
  const target = () => ({ clips: CLIPS.slice(0, 1), projectId: "project", compositionId: "composition", revealCaptions: reveal });
  const many = () => ({ clips: CLIPS, projectId: "project", compositionId: "composition", revealCaptions: reveal });
  const rows = () => mocks.logEmit.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    mocks.transcribeClip.mockReset().mockResolvedValue(transcript());
    mocks.applyTranscripts.mockReset().mockResolvedValue("track-cap");
    mocks.logEmit.mockReset().mockResolvedValue(undefined);
    reveal.mockReset();
    setTranscribing(false);
  });
  afterEach(() => setTranscribing(false));

  it("waits for the input warning decision and cancels without inference or writes", async () => {
    let answer!: (decision: false) => void;
    const pending = runTranscribe({ ...target(), confirmInput: () => new Promise<false>(resolve => { answer = resolve; }) });
    expect(useTranscribeRunStore.getState().transcribing).toBe(true);
    expect(mocks.transcribeClip).not.toHaveBeenCalled();
    await runTranscribe(target());
    expect(mocks.transcribeClip).not.toHaveBeenCalled();
    answer(false);
    expect(await pending).toBe("");
    expect(mocks.applyTranscripts).not.toHaveBeenCalled();
    expect(mocks.logEmit).not.toHaveBeenCalled();
    expect(useTranscribeRunStore.getState().transcribing).toBe(false);
  });

  it("continues with the existing unmodified transcription request after acknowledgement", async () => {
    await runTranscribe({ ...target(), confirmInput: async () => ({ normalizeLayerIds: [] }) });
    expect(mocks.transcribeClip).toHaveBeenCalledExactlyOnceWith("l-1", { requestId: expect.any(String) });
    expect(mocks.applyTranscripts).toHaveBeenCalledTimes(1);
  });

  it("releases the run guard if the input prompt fails", async () => {
    expect(await runTranscribe({ ...target(), confirmInput: async () => { throw new Error("prompt failed"); } })).toContain("prompt failed");
    expect(useTranscribeRunStore.getState().transcribing).toBe(false);
    expect(mocks.transcribeClip).not.toHaveBeenCalled();
  });

  // The two steps in order, and the second fed by the first: the write half
  // takes the normalized transcript returned by the read half. No
  // language goes on the wire — detection is the engine's, not a field's.
  it("transcribes with no language hint, then applies the returned transcript", async () => {
    expect(await runTranscribe(target())).toBe("");
    expect(mocks.transcribeClip).toHaveBeenCalledWith("l-1", { requestId: expect.any(String) });
    expect(mocks.applyTranscripts).toHaveBeenCalledWith([transcript()], "project", "composition", ["l-1"]);
  });

  // A landed transcript is invisible until its editor is open, so a success
  // that revealed nothing would read as a command that did nothing.
  it("reveals the caption panel on success, after the flag clears", async () => {
    reveal.mockImplementation(() => {
      expect(useTranscribeRunStore.getState().transcribing).toBe(false);
    });
    await runTranscribe(target());
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it("reports the cue count and the engine that served the request", async () => {
    await runTranscribe(target());
    expect(rows()[0]).toMatchObject({
      i18n_key: "log.auto_caption_started",
      i18n_args: { clip: "interview.mov" },
      op_state: { state: "Started" },
    });
    expect(rows()[1]).toMatchObject({
      i18n_key: "log.auto_caption_done",
      i18n_args: { cues: 3, engine: "openai" },
      op_state: { state: "Ok" },
    });
    // One op, two rows: the terminal row has to join the Started one or the
    // console never closes the run.
    expect(rows()[0].op_id).toBe(rows()[1].op_id);
  });

  // N reads, one write (docs/features.md#transcribe-and-voiceover). The reads
  // go one at a time in the order given, and every transcript that came back
  // lands in ONE `apply_transcripts` call — one history row, one undo, and the
  // packing sees every cue at once. Each envelope keeps its normalized segments
  // and its source identity.
  it("transcribes several clips one at a time, in order, and applies every transcript in one call", async () => {
    const order: string[] = [];
    let inFlight = 0;
    mocks.transcribeClip.mockImplementation(async (id: string) => {
      order.push(id);
      inFlight += 1;
      expect(inFlight).toBe(1);
      await Promise.resolve();
      inFlight -= 1;
      return transcript(2, { language: id });
    });
    expect(await runTranscribe(many())).toBe("");
    expect(order).toEqual(["l-1", "l-2", "l-3"]);
    expect(mocks.applyTranscripts).toHaveBeenCalledTimes(1);
    expect(mocks.applyTranscripts).toHaveBeenCalledWith(
      ["l-1", "l-2", "l-3"].map((id) => transcript(2, { language: id })),
      "project", "composition", ["l-1", "l-2", "l-3"],
    );
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  // Several clips are counted, not named — their names are in the Caption
  // Panel the moment the cues land. The done row sums the cues and lists every
  // engine that served, so a resolver that changed its mind mid-run is visible.
  it("counts the clips on the Started row and sums cues and engines on the done row", async () => {
    mocks.transcribeClip
      .mockResolvedValueOnce(transcript(3, { backend: "openai" }))
      .mockResolvedValueOnce(transcript(4, { backend: "whisper_cpp" }))
      .mockResolvedValueOnce(transcript(5, { backend: "openai" }));
    await runTranscribe(many());
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({
      i18n_key: "log.auto_caption_started_many",
      i18n_args: { count: 3 },
      op_state: { state: "Started" },
    });
    expect(rows()[1]).toMatchObject({
      i18n_key: "log.auto_caption_done",
      i18n_args: { cues: 12, engine: "openai, whisper_cpp" },
      op_state: { state: "Ok" },
    });
  });

  // Stop at the first failure, land what came back: an engine-wide failure
  // (no model, no key) fails the first clip before anything is billed, and a
  // per-clip one (over the payload cap) must not throw away the transcripts
  // already paid for. The log says both things — the cues that landed as a
  // plain row, and the clip that failed BY NAME as the row that closes the op.
  it("stops at the first clip that fails, lands the transcripts before it, and names the clip", async () => {
    mocks.transcribeClip
      .mockResolvedValueOnce(transcript(3, { language: "one" }))
      .mockRejectedValueOnce(ipcError("audio payload too large for the provider (13 min limit); narrow the window"));
    expect(await runTranscribe(many())).toBe(
      "Error: audio payload too large for the provider (13 min limit); narrow the window",
    );
    expect(mocks.transcribeClip).toHaveBeenCalledTimes(2);
    expect(mocks.applyTranscripts).toHaveBeenCalledTimes(1);
    expect(mocks.applyTranscripts).toHaveBeenCalledWith([transcript(3, { language: "one" })], "project", "composition", ["l-1"]);
    expect(rows()).toHaveLength(3);
    expect(rows()[1]).toMatchObject({ i18n_key: "log.auto_caption_done", i18n_args: { cues: 3 } });
    expect(rows()[1].op_state).toBeUndefined();
    expect(rows()[2]).toMatchObject({
      level: "error",
      i18n_key: "log.auto_caption_failed",
      i18n_args: { clip: "broll.mov" },
      op_id: rows()[0].op_id,
      op_state: { state: "Err" },
    });
    expect(rows()[2].message).toContain("broll.mov");
    expect(rows()[2].message).toContain("audio payload too large");
    // Cues landed, so the panel is revealed; and the run is over.
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(useTranscribeRunStore.getState().transcribing).toBe(false);
  });

  it("applies nothing and reveals nothing when the first clip fails", async () => {
    mocks.transcribeClip.mockRejectedValueOnce(ipcError("no transcription model available — select and prepare a model in Settings → Transcription"));
    expect(await runTranscribe(many())).toContain("Settings → Transcription");
    expect(mocks.transcribeClip).toHaveBeenCalledTimes(1);
    expect(mocks.applyTranscripts).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ i18n_args: { clip: "interview.mov" }, op_state: { state: "Err" } });
  });

  // A refusal keeps its OWN sentence: the whole value of these messages is the
  // instruction they carry, and a generic failure discards it. With no dialog
  // there is no inline slot, so the sentence is what the command gets back AND
  // what the status log shows, under the run's own op.
  it("answers the tool's own message and closes the op as Err", async () => {
    const message = "no API key configured for openai; configure it in Settings → Transcription";
    mocks.transcribeClip.mockRejectedValue(ipcError(message));
    expect(await runTranscribe(target())).toBe(`Error: ${message}`);
    // Nothing was written and nothing was revealed.
    expect(mocks.applyTranscripts).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({
      op_id: rows()[0].op_id,
      op_state: { state: "Err" },
      i18n_args: { reason: `Error: ${message}` },
    });
    expect(rows()[1].message).toContain(message);
    expect(rows()[1].details).not.toHaveProperty("refusal");
  });

  // The exception: admission's refusal is one long sentence written for logs
  // and agents, so the row reads as its short summary and keeps the sentence as
  // the record in its details.
  it("summarizes a resource refusal and keeps the native sentence in the details", async () => {
    const message =
      "resource-capacity-exceeded: Requested 128 MiB working memory exceeds the 64 MiB allowance; raise the Memory target in Settings › Performance";
    mocks.transcribeClip.mockRejectedValue(ipcError(message));
    await runTranscribe(target());
    expect(rows()).toHaveLength(2);
    const failed = rows()[1];
    expect(failed).toMatchObject({ op_id: rows()[0].op_id, op_state: { state: "Err" } });
    const summary = computeRefusalSummary(i18n.t, "transcribe_clip", message);
    expect(summary).not.toBeNull();
    expect(failed.i18n_args.reason).toBe(summary);
    expect(failed.i18n_args.reason).not.toContain("resource-capacity-exceeded");
    expect(failed.details.refusal).toContain(message);
  });

  // A failure clears the in-flight flag: leaving it set would grey the command
  // out for the rest of the session.
  it("re-arms after a failure", async () => {
    mocks.transcribeClip.mockRejectedValueOnce(ipcError("boom"));
    await runTranscribe(target());
    expect(useTranscribeRunStore.getState().transcribing).toBe(false);
    mocks.transcribeClip.mockResolvedValue(transcript());
    expect(await runTranscribe(target())).toBe("");
  });

  // A write failure after a successful read is still a failure of the run —
  // the caption track is the half that touches the project — and it is the row
  // that closes the op.
  it("answers the apply step's failure when that is the one that fails", async () => {
    mocks.applyTranscripts.mockRejectedValue(ipcError("caption track refused"));
    expect(await runTranscribe(target())).toBe("Error: caption track refused");
    expect(reveal).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ op_id: rows()[0].op_id, op_state: { state: "Err" } });
    expect(rows()[1].message).toContain("caption track refused");
  });

  // A second run would bill a second request and race two caption tracks onto
  // the timeline. The command greys out through the same flag; this is the
  // belt under that suspender for a palette entry built before the flag flipped.
  it("refuses to start while another run is in flight", async () => {
    setTranscribing(true);
    expect(await runTranscribe(target())).toBe("");
    expect(mocks.transcribeClip).not.toHaveBeenCalled();
    expect(mocks.logEmit).not.toHaveBeenCalled();
  });

  it("does nothing for an empty clip list", async () => {
    expect(await runTranscribe({ clips: [], projectId: "project", compositionId: "composition", revealCaptions: reveal })).toBe("");
    expect(mocks.transcribeClip).not.toHaveBeenCalled();
    expect(mocks.logEmit).not.toHaveBeenCalled();
    expect(useTranscribeRunStore.getState().transcribing).toBe(false);
  });

  // ADR 0121: a read is a job the run may have joined. Its tag goes on the
  // wire, the store maps it to the job id main minted, and a cancel is its
  // own terminal row — not a failure.
  describe("as a clip-compute job", () => {
    let revision = 1000;
    /// Main announcing the job the call tagged `requestId` is running under.
    const announce = (requestId: string, jobId: string) => receiveComputeJobs({
      revision: ++revision,
      jobs: [{
        job_id: jobId, tool: "transcribe_clip", layer_id: "l-1", media_id: "m", window: { t_start_us: 0, t_end_us: 1 },
        phase: { kind: "queued", reason: null }, phase_since: "t", started_at: "t", origin: { kind: "agent", client: "claude" },
        callers: 2, caller_disconnected: false, request_ids: [requestId],
      }],
    });

    it("tags each read, exposes the tag while it runs, and clears it after", async () => {
      const seen: Array<string | null> = [];
      mocks.transcribeClip.mockImplementation(async (_id: string, opts: { requestId: string }) => {
        seen.push(useTranscribeRunStore.getState().requestId);
        expect(useTranscribeRunStore.getState().requestId).toBe(opts.requestId);
        return transcript();
      });
      await runTranscribe(many());
      expect(new Set(seen).size).toBe(3);
      expect(useTranscribeRunStore.getState().requestId).toBeNull();
    });

    it("names the clips being written while the write runs, after every read, and clears them after", async () => {
      const during: Array<readonly string[] | null> = [];
      mocks.transcribeClip.mockImplementation(async () => {
        during.push(useTranscribeRunStore.getState().applying);
        return transcript();
      });
      let applying: readonly string[] | null = null;
      mocks.applyTranscripts.mockImplementation(async () => {
        applying = useTranscribeRunStore.getState().applying;
        throw ipcError("write failed");
      });
      await runTranscribe(many());
      expect(during).toEqual([null, null, null]);
      expect(applying).toEqual(["l-1", "l-2", "l-3"]);
      expect(useTranscribeRunStore.getState().applying).toBeNull();
    });

    it("logs a cancel as an info row closing the op Ok, keeps what landed, and answers no remedy", async () => {
      mocks.transcribeClip
        .mockResolvedValueOnce(transcript(2))
        .mockImplementationOnce(async (_id: string, opts: { requestId: string }) => {
          announce(opts.requestId, "job-7");
          throw new ComputeCancelledError("job-7");
        });
      expect(await runTranscribe(many())).toBe("");
      // The clip after the cancelled one is not read; the one before lands.
      expect(mocks.transcribeClip).toHaveBeenCalledTimes(2);
      expect(mocks.applyTranscripts).toHaveBeenCalledWith([transcript(2)], "project", "composition", ["l-1"]);
      const last = rows().at(-1);
      expect(last).toMatchObject({
        level: "info",
        i18n_key: "log.auto_caption_cancelled",
        i18n_args: { clip: "broll.mov" },
        details: { job_id: "job-7", layer_id: "l-2" },
        op_id: rows()[0].op_id,
        op_state: { state: "Ok" },
      });
      expect(rows().some((r) => r.level === "error")).toBe(false);
      expect(useTranscribeRunStore.getState().transcribing).toBe(false);
    });

    it("names the job a failed read ran under, joined or not", async () => {
      mocks.transcribeClip.mockImplementationOnce(async (_id: string, opts: { requestId: string }) => {
        announce(opts.requestId, "job-9");
        throw ipcError("engine crashed");
      });
      await runTranscribe(target());
      expect(rows().at(-1)).toMatchObject({ i18n_key: "log.auto_caption_failed", details: { job_id: "job-9" } });
    });
  });
});

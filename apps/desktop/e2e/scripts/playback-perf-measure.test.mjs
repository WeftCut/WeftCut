import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";

import {
  barrierCosts, cellValidity, checkRoute, cpuPoll, measureVisibleFrames, reportExitCode,
  startVisibleFrameSampler, windowError,
} from "./playback-perf-measure.mjs";

const compositionRate = { num: 30, den: 1 };
const sourceRate = { num: 30, den: 1 };
const sample = (atMs, playheadFrame, sourceUs) => ({
  atMs,
  playheadFrame,
  visible: [{ layerId: "clip", sourceUs }],
});
const measure = (samples, source = sourceRate, composition = compositionRate) =>
  measureVisibleFrames(samples, { compositionRate: composition, sourceRate: source });

test("a picture already at the expected source frame is shown on time", () => {
  const result = measure([sample(0, 0, 0), sample(34, 1, 33_333)]);
  assert.deepEqual(result.frames[0], {
    frame: 0, kind: "shown", expectedSourceFrame: 0, latenessMs: 0,
  });
});

test("a picture presented after the playhead advances is late by the sample gap, not stale", () => {
  const result = measure([sample(20, 1, 0), sample(24, 1, 33_333), sample(60, 2, 33_333)]);
  assert.deepEqual(result.frames[0], {
    frame: 1, kind: "shown", expectedSourceFrame: 1, latenessMs: 4,
  });
  assert.equal(result.staleFrames, 0);
});

test("a requested frame never presented before the playhead moves on is stale", () => {
  const result = measure([sample(20, 1, 0), sample(24, 1, 0), sample(60, 2, 66_667)]);
  assert.equal(result.frames[0].kind, "stale");
  assert.equal(result.staleShare, 0.5);
  assert.equal(result.missedShare, 0.5);
});

test("a frame no tick asked for is skipped, and told apart from a stale one", () => {
  const result = measure([sample(0, 0, 0), sample(70, 2, 66_667)]);
  assert.equal(result.frames[1].kind, "skipped");
  assert.equal(result.skippedShare, 1 / 3);
  assert.equal(result.staleFrames, 0);
  assert.equal(result.missedShare, 1 / 3);
});

test("a future picture cannot satisfy earlier requests, even on a faster source", () => {
  const samples = [sample(0, 0, 1_000_000), sample(34, 1, 1_000_000), sample(68, 2, 1_000_000)];
  const result = measure(samples);
  assert.deepEqual(result.frames.map((f) => f.kind), ["stale", "stale", "pending"]);
  const faster = measure([sample(0, 1, 50_000), sample(34, 2, 66_667)], { num: 60, den: 1 });
  assert.deepEqual(faster.frames.map((f) => f.kind), ["stale", "shown"]);
});

test("source PTS values one microsecond apart name the same source frame", () => {
  const result = measure([sample(0, 1, 33_334), sample(34, 2, 66_667)]);
  assert.equal(result.frames[0].kind, "shown");
  assert.equal(result.frames[0].expectedSourceFrame, 1);
});

test("a half-rate source expects the same picture at every second composition boundary", () => {
  const halfRate = { num: 15, den: 1 };
  const result = measure([
    sample(0, 0, 0), sample(34, 1, 0),
    sample(68, 2, 66_667), sample(102, 3, 66_667),
  ], halfRate);
  assert.deepEqual(result.frames.map((frame) => frame.expectedSourceFrame), [0, 0, 1, 1]);
  assert.ok(result.frames.every((frame) => frame.kind === "shown"));
  assert.equal(result.staleFrames, 0);
});

test("a frame is shown only once every clip holds it", () => {
  const both = (atMs, playheadFrame, first, second) => ({
    atMs,
    playheadFrame,
    visible: [{ layerId: "a", sourceUs: first }, { layerId: "b", sourceUs: second }],
  });
  const result = measure([both(34, 1, 33_333, 0), both(38, 1, 33_333, 0), both(70, 2, 66_667, 66_667)]);
  assert.equal(result.frames[0].kind, "stale");
  assert.equal(result.frames[1].kind, "shown");
});

const frameMs = 1000 / compositionRate.num;
const position = (ms) => ({ positionUs: Math.round(ms * 1000) });
function windowCell(samples, endMs, transportMs = endMs) {
  const capture = { samples, startMs: 0, endMs, startRes: position(0), endRes: position(transportMs) };
  return cellValidity([], windowError(capture, measure(samples), compositionRate.num));
}

test("a pending last frame cannot dilute stale or skipped shares", () => {
  const result = measure([sample(0, 0, null), sample(2 * frameMs, 2, null)]);
  assert.equal(result.pendingFrames, 1);
  assert.equal(result.totalFrames, result.staleFrames + result.skippedFrames);
  assert.equal(result.staleShare + result.skippedShare, 1);
  assert.equal(result.missedShare, 1);
});

test("empty and pending-only windows have no completed frame to judge", () => {
  for (const samples of [[sample(0, 0, null), sample(frameMs, 0, null)], []]) {
    assert.equal(measure(samples).missedShare, null);
    const cell = windowCell(samples, frameMs);
    assert.equal(cell.kind, "invalid");
    assert.match(cell.error, /no completed frame/);
  }
});

test("the transport must cover the wall window within one frame of endpoint rounding", () => {
  const samples = [sample(0, 0, 0), sample(500, 15, 500_000), sample(1000, 30, 1_000_000)];
  for (const advanced of [0, 2 * frameMs]) {
    const cell = windowCell(samples, 1000, advanced);
    assert.equal(cell.kind, "invalid");
    assert.match(cell.error, /transport/);
  }
  assert.equal(windowCell(samples, 1000, 1000 - frameMs).kind, "ok");
});

test("a frozen or slow sampled playhead invalidates even an advancing transport", () => {
  for (const step of [0, 1]) {
    const samples = [0, 1, 2].map((i) => sample(i * 1000, i * step, Math.round(i * step * frameMs * 1000)));
    const cell = windowCell(samples, 2000);
    assert.equal(cell.kind, "invalid");
    assert.match(cell.error, /sampled playhead/);
  }
});

test("a sparse sampler cannot excuse a long playhead stall as callback lag", () => {
  const cell = windowCell([sample(0, 0, 0), sample(1000, 1, 33_333)], 1000);
  assert.match(cell.error, /sampled playhead/);
});

const periodMs = 4 * frameMs;
function sampleAtWallTime(atMs) {
  const frame = Math.round(atMs / frameMs);
  return sample(atMs, frame, Math.round(frame * frameMs * 1000));
}

test("a uniformly slow sampler measures skipped frames at any callback phase", () => {
  for (let phaseMs = 0; phaseMs < periodMs; phaseMs++) {
    const samples = [sampleAtWallTime(phaseMs), sampleAtWallTime(phaseMs + periodMs)];
    const cell = windowCell(samples, 2 * periodMs);
    assert.equal(cell.kind, "ok", cell.error);
    assert.ok(measure(samples).skippedFrames > 0);
  }
});

test("a regular sampler that stops early invalidates the window", () => {
  const samples = [0, 1, 2, 3].map((i) => sampleAtWallTime(i * periodMs));
  const cell = windowCell(samples, 5 * periodMs);
  assert.equal(cell.kind, "invalid");
  assert.match(cell.error, /stopped early/);
});

test("a regular sampler that starts late invalidates the window", () => {
  const samples = [2, 3, 4, 5].map((i) => sampleAtWallTime(i * periodMs));
  const cell = windowCell(samples, 5 * periodMs);
  assert.equal(cell.kind, "invalid");
  assert.match(cell.error, /started late/);
});

const hw = { sourceKind: "native-gpu", hwLane: "lane" };
const clip = { layerId: "a", ...hw, builtFromKey: "ffmpeg:original:clip", hwFallbackCount: 0 };

test("only a proven admission spill may mix software into a live hardware cell", () => {
  const software = { ...clip, layerId: "b", sourceKind: "sw", hwFallbackCount: 1 };
  const spill = { ...software, hwDiagnostic: { kind: "failed", reason: "open: hw-budget-exceeded" } };
  const mixed = checkRoute([clip, spill], hw);
  assert.deepEqual(mixed.admissionSpills, ["b"]);
  assert.equal(mixed.unavailable, false);
  assert.equal(cellValidity(mixed.routeDrift).kind, "ok");
  assert.equal(checkRoute([spill], hw).unavailable, true);
  const failure = { ...software, hwDiagnostic: { kind: "failed", reason: "device lost" } };
  const failed = checkRoute([clip, failure], hw);
  assert.deepEqual(failed.admissionSpills, []);
  assert.match(cellValidity(failed.routeDrift).error, /b: .*device lost/);
  assert.equal(cellValidity(checkRoute([software], hw).routeDrift).kind, "invalid");
});

test("software and WebCodecs pins require the live source kind", () => {
  for (const sourceKind of ["sw", "webcodecs"]) {
    assert.equal(cellValidity(checkRoute([clip], { sourceKind }).routeDrift).kind, "invalid");
  }
});

function captureRoute(during, after = clip) {
  let next, live = during;
  const page = {
    window: { __weftcutTest: {
      previewResourceProbe: () => ({ tickPositionUs: 0, positionUs: 33_333 }),
      activeClipProbe: () => live,
      compositorPerfSnapshot: () => ({}),
    } },
    requestAnimationFrame: (callback) => { next = callback; },
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    pre: [clip],
  };
  runInNewContext(`(${startVisibleFrameSampler})({ pre, fps: ${compositionRate.num}, nativeOnly: false })`, page);
  next();
  live = after;
  return page.window.__pbperfVisibleFrames();
}

test("the sampled picture is paired with the saved tick when the live transport has moved on", () => {
  const { samples } = captureRoute({ ...clip, boundFramePtsUs: 0 });
  const [frame] = measure(samples).frames;
  assert.equal(frame.frame, 0);
  assert.equal(frame.kind, "shown");
});

test("route drift invalidates a cell even when the closing probe has recovered", () => {
  const cell = cellValidity(captureRoute({ ...clip, sourceKind: "sw" }).routeDrift);
  assert.equal(cell.kind, "invalid");
  assert.match(cell.error, /a: native-gpu→sw/);
  assert.equal(cellValidity(captureRoute(clip).routeDrift).kind, "ok");
  assert.match(cellValidity(captureRoute(null).routeDrift).error, /probe vanished/);
  assert.match(cellValidity(captureRoute({ ...clip, hwLane: "other" }).routeDrift).error, /hwLane/);
  assert.match(cellValidity(captureRoute({ ...clip, builtFromKey: "other" }).routeDrift).error, /key changed/);
});

test("fallback history catches a hardware failure between samples", () => {
  const { routeDrift } = captureRoute(clip, { ...clip, hwFallbackCount: 1 });
  assert.match(cellValidity(routeDrift).error, /hardware fallback/);
});

test("exit status needs one measured cell and accepts stutter in a partial report", () => {
  const legs = [{ cells: [{ kind: "invalid" }] }, { cells: [{ kind: "unavailable" }, { kind: "error" }] }];
  assert.equal(reportExitCode({ legs }), 2);
  legs.push({ cells: [{ kind: "ok", verdict: { pass: false } }] });
  assert.equal(reportExitCode({ legs }), 0);
});

async function runCli(t, args, status) {
  const exit = new Error("bench exit");
  t.mock.property(process, "argv", [process.execPath, "playback-perf.mjs", ...args]);
  const stop = t.mock.method(process, "exit", () => { throw exit; });
  const messages = [];
  for (const method of ["log", "error"]) t.mock.method(console, method, (line) => messages.push(line));
  await assert.rejects(import(`./playback-perf.mjs?test=${encodeURIComponent(t.name)}`), (e) => e === exit);
  assert.equal(stop.mock.calls[0].arguments[0], status);
  return messages.join("\n");
}

test("missing ffprobe exits 2 during preflight", async (t) => {
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (path) => path.endsWith("index.js") || path.endsWith(".mp4") || exists(path));
  t.mock.property(process, "env", { ...process.env, FFPROBE: import.meta.filename + ".missing" });
  assert.match(await runCli(t, ["--route", "unknown"], 2), /ffprobe failed/);
});

test("engine replay is refused before fixture checks or launch even in a mixed sweep", async (t) => {
  const args = ["--route", "sw,engine", "--replay-after-warmup", "--codec", "unknown"];
  assert.match(await runCli(t, args, 2), /--replay-after-warmup.*engine/);
});

test("the sweep table prints invalid drift and leaves barrier totals unmeasured", async (t) => {
  const cells = [
    { tracks: 1, ...cellValidity(["a: native-gpu→sw"]) },
    { tracks: 2, kind: "ok", verdict: { pass: true }, metrics: { cpu: {} }, gpu: {},
      perClip: [{ barrierP50: 1, barrierP95: 2, barrierMax: 3 }], barrierWallShare: null },
  ];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ legs: [{ label: "leg", cells }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.match(table, /leg \| 1 \| invalid .*a: native-gpu→sw/);
  assert.match(table, /leg \| 2 .*1\.00 \| 2\.00 \| 3\.00 .*not measured/);
});

test("a failed CPU read cannot count as a quiet poll", () => {
  for (const metrics of [null, [], [{}], [{ cpu: { percentCPUUsage: NaN } }]])
    assert.equal(cpuPoll(metrics, 1), "failed");
  assert.equal(cpuPoll([{ cpu: { percentCPUUsage: 0 } }], 1), "quiet");
});

test("barrier percentiles and decode rates cannot establish a measured total", () => {
  const costs = barrierCosts([{ barrierP50: 1, decodeFps: 30, fenceForcedWaitMs: 2 }], 1);
  assert.equal(costs.barrierWallShare, null);
  assert.ok(costs.fenceSpinShare > 0);
});

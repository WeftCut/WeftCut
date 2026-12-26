import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import { PNG } from "pngjs";
import { bakeMotif, drawMotif, motifOptions, motifPackage, motifLayout, motifCell, motifDisk, motifFrames, motifScreen } from "./playback-perf-motif.mjs";
import { BENCH_MATRIX, benchFixturePath } from "./gen-decode-bench-fixtures.mjs";
import { RESOURCE_MEMORY_RANGE } from "../../src/shared/resource-policy.ts";

import {
  smoothTrackCeiling, pictureTargets, sequenceError, motifCosts, pausedMotifSeeks, seekCosts, pixiMotifProof,
  barrierCosts, capturePreview, cellValidity, checkRoute, cpuPoll, measureScreen, measureVisibleFrames, reportExitCode,
  startVisibleFrameSampler, windowError, routeUnsettled, workerSample, workerMetrics, workerReport,
  settleFailure, pinEngine, pinViewer, playbackDivisor, threadTargets, memoryPinError, memoryTarget,
  collectEngineWindow, copyPathStages, joinPictureStages,
  beforeWindowFailure, engineOpeningError, enginePinError, enginePlan, engineRoute, engineUnavailable, engineWindow, engineCounters, engineDrift,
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

test("the ten-bit playback rows cover both resolutions with the probed format", () => {
  for (const [key, codec, pixFmt] of [["hi10p", "hevc", "yuv420p10le"], ["prores", "prores", "yuv422p10le"]]) {
    for (const [width, height] of [[1920, 1080], [3840, 2160]]) {
      const name = key + "-" + height;
      const row = BENCH_MATRIX.find(r => r.name === name);
      assert.ok(row, name);
      assert.deepEqual([row.codec, row.width, row.height, row.pixFmt], [codec, width, height, pixFmt]);
      assert.equal(row.args[row.args.indexOf("-pix_fmt") + 1], pixFmt);
      assert.ok(benchFixturePath(name).endsWith(name + "." + row.ext));
    }
  }
});

test("the UHD HDR row changes only the Main 10 source colour", () => {
  const sdr = BENCH_MATRIX.find(r => r.name === "hi10p-2160");
  const hdr = BENCH_MATRIX.find(r => r.name === "hdr10-2160");
  const args = [...sdr.args];
  for (const [flag, value] of [["-color_primaries", "bt2020"], ["-color_trc", "smpte2084"], ["-colorspace", "bt2020nc"]]) {
    const index = args.indexOf(flag);
    assert.equal(args[index + 1], "bt709");
    args[index + 1] = value;
  }
  const params = args.indexOf("-x265-params") + 1;
  assert.match(args[params], /:colorprim=bt709:transfer=bt709:colormatrix=bt709$/);
  args[params] = args[params].replace(/:colorprim=.*/, ":colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc");
  assert.deepEqual(hdr, { ...sdr, name: "hdr10-2160", args });
});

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

test("a layer promoted back after a budget refusal is on route, another failure is not", () => {
  const refused = { ...clip, hwFallbackCount: 1, hwDiagnostic: { kind: "failed", reason: "open: hw-budget-exceeded" } };
  const promoted = checkRoute([clip, { ...refused, layerId: "b" }], hw);
  assert.deepEqual([promoted.routeDrift, promoted.admissionSpills, promoted.unavailable], [[], [], false]);
  const lost = { ...refused, layerId: "b", hwDiagnostic: { kind: "failed", reason: "device lost" } };
  assert.match(cellValidity(checkRoute([clip, lost], hw).routeDrift).error, /b: .*device lost/);
});

test("the route is judged only after swaps end and every hardware reader holds a session", () => {
  const two = [clip, { ...clip, layerId: "b" }];
  const shared = { ...hw, hwLane: "d3d11va" };
  assert.equal(routeUnsettled(two, 2, shared), null);
  assert.match(routeUnsettled(two, 1, shared), /2 layers read native-gpu.*holds 1/);
  assert.match(routeUnsettled([clip, { ...clip, layerId: "b", swapTargetKey: "ffmpeg:original:new" }], 2, shared), /b is still swapping/);
  const spill = { ...clip, layerId: "b", sourceKind: "sw" };
  assert.equal(routeUnsettled([clip, spill], 1, shared), null);
  // A lane that takes no session from the budget settles with none held.
  assert.equal(routeUnsettled(two, 0, { ...hw, hwLane: "videotoolbox" }), null);
  assert.match(routeUnsettled([clip, { ...clip, layerId: "b", swapTargetKey: "ffmpeg:original:new" }], 0, { ...hw, hwLane: "videotoolbox" }), /b is still swapping/);
  assert.equal(routeUnsettled([{ ...clip, sourceKind: "sw" }], null, { sourceKind: "sw" }), null);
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
  assert.doesNotMatch(table, /Baked Motifs|request→resident|picture lead/);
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

const bars = [
  [255, 0, 0], [0, 255, 0], [255, 255, 0],
  [0, 0, 255], [255, 0, 255], [0, 255, 255],
];

// Project testsrc2's bars and frame-seeded mask onto the fitted preview.
function fixture(frame, { source = 1080, scale = 1, checker = true } = {}) {
  const image = new PNG({ width: 320 * scale, height: 180 * scale });
  let seed = frame;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const u = (x + 0.5) / image.width, v = (y + 0.5) / image.height;
      const sx = Math.floor(u * source * 16 / 9), sy = Math.floor(v * source);
      let rgb = bars[Math.floor(u * 6)];
      if (checker && u >= 5 / 8 && u < 7 / 8 && v >= 5 / 8 && v < 7 / 8 && !((sx ^ sy) & 16)) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const alpha = (seed >>> 24) / 255;
        rgb = rgb.map((c, i) => Math.round(c * (1 - alpha) + [0, 255, 128][i] * alpha));
      }
      image.data.set([...rgb, 255], (y * image.width + x) * 4);
    }
  }
  return image;
}

const shot = (image) => ({ png: PNG.sync.write(image) });

test("both edges reject blank, empty and wrongly ordered previews even if pixels change", () => {
  const valid = shot(fixture(0));
  const wrong = fixture(1);
  for (let y = 0; y < wrong.height; y++) {
    const row = y * wrong.width * 4;
    wrong.data.fill(Buffer.from([...bars[1], 255]), row, row + 4 * Math.floor(wrong.width / 6));
  }
  const solid = (rgba) => {
    const image = new PNG({ width: 320, height: 180 });
    image.data.fill(Buffer.from(rgba));
    return image;
  };
  const black = solid([0, 0, 0, 255]);
  const empty = solid([0, 0, 0, 255]);
  const centre = (empty.height / 2 * empty.width + empty.width / 2) * 4;
  empty.data.fill(255, centre - 4 * 8, centre + 4 * 8);
  for (const image of [wrong, empty, black, solid([255, 255, 255, 255]), solid([0, 0, 0, 0]), solid([...bars[0], 255])]) {
    const bad = shot(image);
    for (const pair of [[bad, valid], [valid, bad]]) {
      const cell = cellValidity([], null, measureScreen(...pair, 1920, 1080));
      assert.equal(cell.kind, "invalid");
      assert.match(cell.error, /^no picture on screen: (before|after): unexpected RGBA bars/);
    }
  }
});

test("transparent pixels cannot supply fixture colours from hidden RGB", () => {
  const image = fixture(1);
  for (let p = 3; p < image.data.length; p += 4) image.data[p] = 0;
  const screen = measureScreen(shot(fixture(0)), shot(image), 1920, 1080);
  assert.match(screen.error, /after: unexpected RGBA bars/);
});

test("colour bars without the fixture checker cannot pass as a change of picture", () => {
  const screen = measureScreen(shot(fixture(0, { checker: false })), shot(fixture(1)), 1920, 1080);
  assert.match(screen.error, /before: missing checker/);
});

test("a held first or later frame invalidates the cell even with a changing overlay", () => {
  for (const frame of [0, 123]) {
    const image = fixture(frame);
    const before = shot(image);
    assert.match(measureScreen(before, before, 1920, 1080).error, /no motion/);
    image.data.fill(255, 0, image.width * 4);
    const screen = measureScreen(before, shot(image), 1920, 1080);
    const cell = cellValidity([], null, screen);
    assert.equal(cell.kind, "invalid");
    assert.match(cell.error, /^no picture on screen: no motion/);
  }
});

test("a colour shift shared with the plain bar cannot prove motion", () => {
  const image = fixture(1);
  const before = shot(image);
  for (let p = 1; p < image.data.length; p += 4) image.data[p] = Math.min(255, image.data[p] + 1);
  const screen = measureScreen(before, shot(image), 1920, 1080);
  assert.match(screen.error, /no motion/);
});

test("a moving fixture survives fit, letterboxing, display scale, colour conversion and quantization", async () => {
  for (const [source, scale] of [[1080, 1.5], [2160, 2]]) {
    const box = { x: 40, y: 60, width: 320, height: 180 };
    const document = { querySelector: (selector) => selector === "canvas.pixi-preview-canvas"
      ? { getBoundingClientRect: () => box } : null };
    const capture = (frame) => capturePreview({
      evaluate: (fn) => runInNewContext(`(${fn})()`, { document }),
      screenshot: ({ clip }) => {
        const image = fixture(frame, { source, scale });
        // Mix channels, compress into video range and discard low bits.
        for (let p = 0; p < image.data.length; p += 4) {
          const [r, g, b] = image.data.subarray(p, p + 3);
          const mixed = [3 * r + g, 3 * g + b, 3 * b + r];
          image.data.set(mixed.map((v) => (16 + 219 * v / (4 * 255)) & ~7), p);
        }
        const panel = new PNG({ width: 400 * scale, height: 300 * scale });
        image.bitblt(panel, 0, 0, image.width, image.height, box.x * scale, box.y * scale);
        const crop = new PNG({ width: clip.width * scale, height: clip.height * scale });
        panel.bitblt(crop, clip.x * scale, clip.y * scale, crop.width, crop.height, 0, 0);
        return PNG.sync.write(crop);
      },
    });
    const screen = measureScreen(await capture(0), await capture(600), source * 16 / 9, source);
    assert.equal(cellValidity([], null, screen).kind, "ok", screen.error);
  }
});

test("missing canvas or failed screen capture invalidates the cell alongside route drift", async () => {
  const missing = await capturePreview({
    evaluate: (fn) => runInNewContext(`(${fn})()`, { document: { querySelector: () => null } }),
  });
  const failed = await capturePreview({ evaluate: () => ({}), screenshot: () => { throw new Error("lost surface"); } });
  const cell = cellValidity(["lane changed"], null, measureScreen(missing, failed, 1920, 1080));
  assert.equal(cell.kind, "invalid");
  assert.match(cell.error, /^no picture on screen: before: no visible preview canvas; after: capture failed: lost surface/);
  assert.match(cell.error, /route drift: lane changed/);
  const unreadable = measureScreen(shot(fixture(0)), { png: Buffer.alloc(0) }, 1920, 1080);
  assert.match(unreadable.error, /after: unreadable screenshot/);
});

const scope = { view: "5", revision: "4", session: "3" };
const attempt = { worker: "2", scope };
const plan = { kind: "Planned", ...attempt, atMs: 10, delivery: "bytes",
  clips: [{ layerId: "b", clipIndex: 9, lane: "sw" }, { layerId: "a", clipIndex: 6, lane: "sw" }] };
const layers = ["a", "b"];

function screenAt(frame = 0) {
  const picture = { view: scope.view, revision: scope.revision, epoch: "9223372036854775808",
    positionUs: String(Math.round(frame * frameMs * 1000)), id: String(frame), delivery: "bytes" };
  return { owner: "engine", reason: null, picture, submitted: picture, renderFailures: 0,
    tick: { epoch: picture.epoch, picture, outcome: "exact" },
    ticks: { exact: 4, late: 3, hold: 2, none: 1 }, ownerCompositeCount: 7,
    giveBacks: { draw: 1 }, waits: 1, clearTimeouts: 1, yields: 1 };
}

function engineFixture() {
  const samples = [0, 1, 2, 4].map((frame) => ({ atMs: frame * frameMs, playheadFrame: frame, screen: screenAt(frame) }));
  const capture = { timeOrigin: 100, startMs: 0, endMs: 140, startScreen: screenAt(), endScreen: screenAt(4),
    samples, lagFrames: [4, 1, 3, 2] };
  const events = [plan, { kind: "serving", scope, atMs: 15 }];
  const pictures = samples.map(({ screen: { picture }, atMs }) => ({
    ...attempt, atMs: 95 + atMs, publication: { positionUs: picture.positionUs, epoch: picture.epoch },
    selections: [6, 9].map((clipIndex) => ({ clipIndex, requestedSourceUs: picture.positionUs, ptsUs: picture.positionUs })),
    timing: { copyStartedUs: "7", copyCompletedUs: "10", publishedUs: "12" },
  }));
  const journal = { events, pictures, progress: [] };
  return { capture, journal, run: () => engineWindow(capture, journal, layers, plan) };
}

test("the grid scores selected PTS per staged layer even when the composition advances past a frozen decoder", () => {
  const { capture, journal, run } = engineFixture();
  const [first, second, third, last] = journal.pictures;
  second.selections[1].ptsUs = first.selections[1].ptsUs;
  third.selections.pop();
  last.selections.shift();
  capture.samples[1].screen.picture = screenAt(2).picture;
  const { samples, error } = run();
  assert.equal(error, null);
  assert.deepEqual(samples[1].visible, [{ layerId: "a", sourceUs: 33_333 }, { layerId: "b", sourceUs: 0 }]);
  assert.equal(samples[2].visible[1].sourceUs, null);
  assert.deepEqual(measure(samples).frames.map((f) => f.kind), ["shown", "stale", "stale", "skipped", "pending"]);
  assert.equal(measure(samples).missedShare, 3 / 4);
});

test("reused indices and grid times cannot cross view, revision, session, worker or epoch", () => {
  const { journal, run } = engineFixture();
  const row = journal.pictures[1];
  const wrong = { ...row, selections: [] };
  for (const key of Object.keys(scope)) {
    const other = { ...scope, [key]: "99" };
    journal.pictures.push({ ...wrong, scope: other });
    journal.events.splice(1, 0, { ...plan, scope: other, clips: [] });
  }
  journal.pictures.push({ ...wrong, worker: "1" },
    { ...wrong, publication: { ...row.publication, epoch: "9223372036854775809" } });
  assert.equal(measure(run().samples).shownFrames, 4);
  journal.pictures.push(row);
  assert.match(run().error, /ambiguous publication/);
  journal.pictures.length = 0;
  assert.match(run().error, /missing/);
});

test("settling requires the complete serving plan and a current submission", () => {
  const { journal: { events } } = engineFixture();
  const s = screenAt();
  assert.equal(engineOpeningError(s), null);
  assert.equal(engineOpeningError({ ...s, tick: { ...s.tick, outcome: "late" } }), null);
  for (const patch of [{ waitingForClear: true }, { submitted: null }, { picture: screenAt(1).picture },
    { tick: { ...s.tick, outcome: "hold" } }, { tick: { ...s.tick, epoch: "1" } }, { tick: screenAt(1).tick }]) {
    assert.match(engineOpeningError({ ...s, ...patch }), /current submitted/);
  }
  assert.equal(enginePlan(events, s.picture, layers), plan);
  assert.equal(enginePlan(events, s.picture, layers, 14), null);
  assert.equal(enginePlan(events, { ...s.picture, revision: "1" }, layers), null);
  assert.equal(enginePlan(events, { ...s.picture, delivery: "shared-d3d11" }, layers), null);
  assert.equal(enginePlan(events, s.picture, ["a", "c"]), null);
  assert.equal(enginePlan(events, s.picture, ["a"]), null);
  events.push({ kind: "failed", cause: "previous" }, { kind: "denied", reason: { admissionDenied: "sessions" } });
  assert.match(engineUnavailable(events, null), /denied.*sessions/);
  assert.match(engineUnavailable([], s), /no serving plan/);
  assert.match(engineUnavailable([{ kind: "Exit", exit: { kind: "setup" } }], s), /Exit.*setup/);
  assert.match(engineUnavailable([], null), /owner absent/);
  assert.match(engineDrift(engineFixture().capture, [], null), /missing serving plan/);
});

test("each owner sample and every handover counter can invalidate an otherwise recovered window", () => {
  const { capture, journal, run } = engineFixture();
  for (const owner of ["pixi", "yielded"]) {
    capture.samples[1].screen = { ...screenAt(1), owner, reason: "draw" };
    assert.match(run().error, new RegExp(owner + ".*draw.*33 ms"));
  }
  capture.samples[1].screen = null;
  assert.match(run().error, /owner absent/);
  capture.samples[1].screen = screenAt(1);
  for (const key of ["ownerCompositeCount", "renderFailures", "yields", "waits", "clearTimeouts"]) {
    capture.endScreen[key]++;
    assert.match(run().error, new RegExp(key));
    capture.endScreen[key]--;
  }
  capture.endScreen.giveBacks.draw++;
  assert.match(run().error, /giveBacks draw/);
  capture.endScreen = screenAt(4);
  capture.endScreen.giveBacks = {};
  assert.match(run().error, /giveBacks draw/);
  capture.endScreen = screenAt(4);
  capture.endScreen.submitted.revision = "9";
  assert.match(run().error, /changed route/);
  capture.endScreen = screenAt(4);
  capture.endScreen.submitted.delivery = "shared-d3d11";
  assert.match(run().error, /changed route/);
  capture.endScreen = screenAt(4);
  assert.equal(engineDrift(capture, journal.events, plan), null);
  assert.match(engineWindow(capture, journal, layers, { ...plan, worker: "1" }).error, /changed after route pin/);
  assert.match(engineWindow(capture, journal, layers, { ...plan, scope: { ...scope, session: "2" } }).error, /changed after route pin/);
  capture.startScreen.owner = "pixi";
  assert.match(run().error, /pixi/);
});

test("a park before the window keeps the document cause across the worker acknowledgement", () => {
  const { capture, journal, run } = engineFixture();
  const park = { kind: "parked", view: scope.view, revision: scope.revision, reason: "lag", atMs: 90 };
  const end = { ...attempt, kind: "Ended", reason: "parked", atMs: 91 };
  capture.startScreen = { owner: "pixi", reason: "parked" };
  journal.events.push(park, { ...park, revision: "other", reason: "hidden" }, end);
  assert.match(run().error, /owner pixi .*parked.*lag/);
  assert.match(beforeWindowFailure("clock stopped", journal.events, plan), /clock stopped.*lag/);
  assert.match(engineUnavailable([park, end]), /parked.*lag/);
  assert.match(engineUnavailable([end]), /Ended.*parked/);
  assert.match(engineUnavailable([park, { ...end, reason: "hostGone" }]), /Ended.*hostGone/);
  assert.equal(engineDrift(capture, [], null), "owner pixi (parked)");
});

test("pre-window diagnostics exclude stale attempts, other views and unrelated workers", () => {
  const { journal: { events } } = engineFixture();
  const failed = { kind: "failed", atMs: 12, view: scope.view, cause: { message: "old" } };
  events.splice(1, 0, failed);
  events.push({ ...failed, atMs: 20, view: "other" }, { ...failed, atMs: 21, worker: "other" });
  assert.equal(beforeWindowFailure("waiting", events, plan), "waiting");
  const previous = { ...failed, atMs: plan.atMs - 1 };
  assert.equal(beforeWindowFailure("waiting", [previous], plan), "waiting");
  assert.match(beforeWindowFailure("waiting", [failed], plan), /failed old/);
  const refused = { ...attempt, kind: "Refused", atMs: 26, reason: { admissionDenied: "bytes" },
    planDenial: { reason: "bytes", detail: "GPU bytes asked=42 limit=21" } };
  events.push(refused, { kind: "serving", scope: { ...scope, session: "other" }, atMs: 27 });
  assert.match(beforeWindowFailure("owner pixi", events, plan), /Refused bytes — GPU bytes asked=42 limit=21/);
});

test("the in-window journal explains both an observed give-back and a refusal that arrives first", () => {
  const { capture, journal, run } = engineFixture();
  const failure = { ...attempt, kind: "Ended", reason: { admissionDenied: "bytes" }, atMs: 125 };
  const capacity = { ...attempt, kind: "capacityDenied", denial: { reason: "bytes", detail: "GPU bytes asked=42 limit=21" }, atMs: 120 };
  capture.samples[1].screen = { owner: "pixi", reason: "denied" };
  journal.events.push(capacity, failure);
  assert.equal(run().error, "Ended bytes — GPU bytes asked=42 limit=21");
  capacity.atMs = 99;
  journal.events.push({ ...capacity, atMs: 170, denial: { reason: "bytes", detail: "later denial" } });
  assert.equal(run().error, "Ended bytes — GPU bytes asked=42 limit=21");
  journal.events.pop();
  failure.atMs = 150;
  assert.match(run().error, /owner pixi .*33 ms.*Ended bytes — GPU bytes asked=42 limit=21/);
  journal.events.pop();
  journal.events.push({ kind: "parked", view: scope.view, revision: scope.revision, reason: "stall", atMs: 160 });
  capture.samples[1].screen.reason = "parked";
  assert.match(run().error, /owner pixi .*33 ms.*parked.*stall/);
  journal.events.pop();
  journal.events.push({ kind: "refused", view: scope.view, reason: { refused: { other: "frame missing" } }, atMs: 111 });
  assert.match(run().error, /refused.*frame missing/);
});

test("the first in-window event for this view or worker wins over later symptoms", () => {
  const { journal: { events }, capture, run } = engineFixture();
  const parked = { kind: "parked", atMs: 105, view: scope.view, reason: "crop" };
  events.push({ ...parked, atMs: 99 }, { ...parked, view: "other" }, { kind: "Failure", worker: "other", atMs: 130 },
    { ...parked, atMs: 241 });
  assert.equal(run().error, null);
  capture.samples[1].screen.owner = "pixi";
  for (const kind of ["parked", "refused", "failed", "denied", "Ended", "Invalid", "Refused", "Failure", "Exit", "Settled"]) {
    const row = { kind, atMs: 110, ...attempt, reason: "cause" };
    events.splice(-1, 0, row, { ...parked, atMs: 190 });
    assert.match(run().error, new RegExp(kind + ".*cause"));
    row.atMs = 180;
    assert.match(run().error, /pixi/);
    events.splice(-3, 2);
  }
  capture.samples[1].screen = screenAt(1);
  events.push({ kind: "failed", atMs: 200, cause: { message: "lost" }, view: scope.view });
  assert.match(run().error, /failed.*lost/);
});

function totals(base, factor) {
  const values = (obj) => Object.fromEntries(Object.entries(obj).map(([k, n]) => [k, String(base + factor * n)]));
  return {
    ...values({ published: 2, publicationWaitTotalUs: 10, outputStarvedUs: 12 }),
    scheduling: values({ published: 3, lateAtCompletion: 1, lateWaitingForOutput: 2, lateDuringCopy: 4,
      skippedGridFrames: 5, recoveryEntries: 6, discontinuities: 7, predictionExpiries: 8 }),
    decoder: values({ opens: 2, closes: 3, seekAttempts: 4, seekVetoes: 5, framesDecoded: 6,
      decodeWaitTotalUs: 2, mutexWaitTotalUs: 4, drawRecordSubmitTotalUs: 6, readbackWaitTotalUs: 8 }),
  };
}

test("only same-attempt Progress deltas pay for worker cost per actual handoff", () => {
  const { journal, capture, run } = engineFixture();
  const before = totals(15, 1), after = totals(15, 2);
  journal.progress = [[80, after], [100, before], [240, after], [241, before]]
    .map(([atMs, counters]) => ({ ...attempt, atMs, counters }));
  journal.progress.push({ ...attempt, worker: "1", atMs: 240, counters: before });
  capture.endScreen.ticks = { exact: 10, late: 7, hold: 5, none: 3 };
  const stats = run().stats;
  assert.deepEqual(stats.ticks, { exact: 6, late: 4, hold: 3, none: 2 });
  assert.equal(stats.published, 2);
  assert.deepEqual(stats.scheduling, { published: 3, lateAtCompletion: 1, lateWaitingForOutput: 2, lateDuringCopy: 4,
    skippedGridFrames: 5, recoveryEntries: 6, discontinuities: 7, predictionExpiries: 8 });
  assert.deepEqual(stats.decoder, { opens: 2, closes: 3, seekAttempts: 4, seekVetoes: 5, framesDecoded: 6 });
  assert.deepEqual(stats.perPictureUs, { decodeWait: 1, mutexWait: 2, drawRecordSubmit: 3, readbackWait: 4,
    publicationWait: 5, outputStarved: 6 });
  assert.equal(engineCounters(before, before).perPictureUs.decodeWait, null);
  journal.progress.length = 1;
  assert.equal(run().stats.published, undefined);
});

test("timing covers all publications received in the window and lag covers late ticks", () => {
  const { journal, capture, run } = engineFixture();
  const first = journal.pictures[0];
  journal.pictures.push({ ...first, atMs: 241 }, { ...first, atMs: 150, worker: "3" });
  journal.pictures[2].timing = { copyStartedUs: "1", copyCompletedUs: "12", publishedUs: "15" };
  const { stats } = run();
  assert.equal(stats.medianFrames, 2.5);
  assert.equal(stats.maxFrames, 4);
  assert.deepEqual(stats.timingUs, { count: 3, copy: { p50: 3, p95: 11, max: 11 }, publication: { p50: 2, p95: 3, max: 3 } });
  capture.lagFrames = [];
  assert.equal(run().stats.medianFrames, 0);
});

test("the page sampler pairs the saved tick with the submitted screen and unsubscribes at close", () => {
  let next, listener, stopped = false;
  const opening = screenAt(), bound = screenAt(2);
  let screen = opening;
  const page = {
    window: { __weftcutTest: {
      previewResourceProbe: () => ({ tickPositionUs: 33_333 }),
      nativeVideoScreen: () => screen,
      nativeVideoTicks: (cb) => { listener = cb; return () => { stopped = true; }; },
      compositorPerfSnapshot: () => ({}),
    } },
    requestAnimationFrame: (cb) => { next = cb; },
    cancelAnimationFrame() {},
    performance: { now: () => 0, timeOrigin: 100 },
  };
  const result = runInNewContext(`(${startVisibleFrameSampler})({ pre: [], fps: 30, nativeOnly: true })`, page);
  assert.equal(result.startScreen, opening);
  screen = { ...bound, submitted: opening.picture };
  listener({ ...opening.tick, outcome: "late", tickUs: "66667" });
  listener(bound.tick);
  next();
  screen = bound;
  const capture = page.window.__pbperfVisibleFrames();
  assert.equal(capture.timeOrigin, 100);
  assert.equal(capture.fps, 30);
  assert.equal(capture.startScreen, opening);
  assert.equal(capture.endScreen, bound);
  assert.equal(stopped, true);
  assert.deepEqual([...capture.lagFrames], [2]);
  assert.equal(capture.samples[0].playheadFrame, 1);
  assert.equal(capture.samples[0].screen.submitted, opening.picture);
  assert.deepEqual([...capture.routeDrift], []);
  page.window.__weftcutTest.previewResourceProbe = () => null;
  next();
  assert.match(page.window.__pbperfVisibleFrames().routeDrift[0], /lost the playhead/);
});

test("Linux uses bytes, copy can be pinned, and lead zero survives launch", () => {
  const sw = engineRoute("engine", "linux", undefined, "software");
  assert.equal(enginePinError(plan, sw), null);
  assert.match(enginePinError(plan, engineRoute("engine", "linux", undefined, "nvdec")), /nvdec unavailable.*sw/);
  assert.match(enginePinError({ ...plan, delivery: "shared-d3d11" }, sw), /expected bytes/);
  assert.deepEqual(engineRoute("engine", "win32").env, { WEFTCUT_NATIVE_VIDEO: "viewer" });
  assert.equal(sw.nativeMode, "copy");
  assert.deepEqual(engineRoute("engine-copy", "win32", "0").env,
    { WEFTCUT_NATIVE_VIDEO: "copy", WEFTCUT_FORCE_HW_LANE: "software", WEFTCUT_E2E_VIDEO_LEAD: "0" });
});

test("macOS proves IOSurface delivery separately from VideoToolbox and refuses either substitution", () => {
  const viewer = engineRoute("engine", "darwin");
  const copy = engineRoute("engine-copy", "darwin");
  assert.deepEqual(viewer.env, { WEFTCUT_NATIVE_VIDEO: "viewer" });
  assert.deepEqual(copy.env, { WEFTCUT_NATIVE_VIDEO: "copy", WEFTCUT_FORCE_HW_LANE: "software" });
  const shared = { ...plan, delivery: "shared-iosurface", clips: [plan.clips[0], { ...plan.clips[1], lane: "videotoolbox" }] };
  assert.equal(enginePinError(shared, viewer), null);
  assert.equal(enginePinError(plan, copy), null);
  assert.match(enginePinError(plan, viewer), /expected shared-iosurface/);
  assert.match(enginePinError(shared, copy), /expected bytes/);
  assert.match(enginePinError({ ...plan, clips: shared.clips }, copy), /sw unavailable/);
  const { journal, capture } = engineFixture();
  const events = journal.events.map(e => e === plan ? shared : e);
  const picture = { ...capture.startScreen.submitted, delivery: shared.delivery };
  const serving = enginePlan(events, picture, layers);
  assert.equal(serving, shared);
  assert.equal(enginePlan(events, capture.startScreen.submitted, layers), null);
  assert.equal(pinEngine({ ...journal, events }, serving, {}).routeProof.delivery, picture.delivery);
});

test("Windows proves the published delivery independently of every planned lane", () => {
  const viewer = engineRoute("engine", "win32", undefined, "software");
  const copy = engineRoute("engine-copy", "win32");
  const shared = { ...plan, delivery: "shared-d3d11" };
  const mixed = { ...shared, clips: [plan.clips[0], { ...plan.clips[1], lane: "d3d11va" }] };
  assert.equal(enginePinError(shared, viewer), null);
  assert.match(enginePinError(plan, viewer), /expected shared-d3d11/);
  assert.match(enginePinError(mixed, viewer), /sw unavailable/);
  assert.equal(enginePinError(mixed, engineRoute("engine", "win32")), null);
  assert.equal(enginePinError(plan, copy), null);
  assert.match(enginePinError(shared, copy), /expected bytes/);
  assert.match(enginePinError({ ...plan, clips: mixed.clips }, copy), /sw unavailable/);
  const { journal, capture } = engineFixture();
  const events = journal.events.map(e => e === plan ? mixed : e);
  const picture = { ...capture.startScreen.submitted, delivery: "shared-d3d11" };
  const serving = enginePlan(events, picture, layers);
  assert.equal(serving, mixed);
  const { routeProof } = pinEngine({ ...journal, events }, serving, {});
  assert.equal(routeProof.delivery, picture.delivery);
  assert.deepEqual(routeProof.clips.map(c => c.lane), ["sw", "d3d11va"]);
});

test("copy replay is refused in preflight", async (t) => {
  assert.match(await runCli(t, ["--route", "engine-copy", "--replay-after-warmup"], 2), /--replay-after-warmup/);
});

test("an out-of-range lead is refused in preflight", async (t) => {
  assert.match(await runCli(t, ["--route", "engine", "--lead", "3"], 2), /--lead.*0, 1 or 2/);
});

test("the sweep prints the observed delivery, lead and thread counts even for a failed window", async (t) => {
  const routeProof = { ...plan, width: 960, height: 540, leadFrames: 0, softwareThreads: 4, decoderThreads: 1 };
  const cells = [
    { tracks: 1, kind: "ok", routeProof, verdict: { pass: true }, metrics: { cpu: {} }, gpu: {},
      nativeMode: "viewer", perClip: [], engineStats: engineCounters(totals(0, 1), totals(0, 2)) },
    { tracks: 2, routeProof, ...cellValidity(["waits moved"]) },
  ];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ legs: [{ route: "engine-copy", label: "leg", cells }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.match(table, /lead \| software threads \| decoder threads \| error/);
  const rows = table.split("\n").filter((line) => line.startsWith("|")).slice(0, 4);
  for (const row of rows) assert.equal(row.split("|").length, rows[0].split("|").length);
  assert.match(table, /smooth .* 2 \| 1 \/ 2 \/ 4 \| 5 .*viewer \| 960x540 \| bytes \| sw, sw \| 0 \| 4 \| 1/);
  assert.match(table, /invalid .*bytes \| sw, sw \| 0 \| 4 \| 1 \| route drift: waits moved/);
  assert.doesNotMatch(table, /ring fate absent/);
});

test("Linux host samples read only process ticks and scale RSS by the system page size", () => {
  const units = { ticksPerSecond: 250, pageBytes: 16384 };
  const stat = "73 (video ) host) S 1 2 3 4 5 6 7 8 9 10 100 25 11 12 13 14 15 16 17 18 128 19\n";
  assert.deepEqual(workerSample("linux", stat, 73, units), { cpuMs: 500, memMb: 2 });
  assert.equal(workerSample("linux", stat, 7, units), null);
  assert.equal(workerSample("linux", "73 (exited) X", 73, units), null);
  assert.equal(workerSample("linux", stat.replaceAll(")", ""), 73, units), null);
  assert.equal(workerSample("linux", stat.replace("100 25", "-100 25"), 73, units), null);
  assert.equal(workerSample("linux", stat, 73, { ticksPerSecond: 250 }), null);
  assert.equal(workerSample("linux", stat, 73, { ...units, ticksPerSecond: 0 }), null);
});

test("macOS host samples read cumulative minutes and hundredths and RSS in KiB", () => {
  assert.deepEqual(workerSample("darwin", "   73  123:04.56  1536\n", 73), { cpuMs: 7384560, memMb: 1.5 });
  assert.equal(workerSample("darwin", "73 1:03 123", 73), null);
  assert.equal(workerSample("darwin", "73 0:00.00 0", 73), null);
});

test("Windows host samples read processor ticks and working set bytes for the pinned PID", () => {
  assert.deepEqual(workerSample("win32", "73 1250000 3145728\r\n", 73), { cpuMs: 125, memMb: 3 });
  for (const raw of ["", "72 1250000 3145728", "73 -1 42", "73 0 ?", "73 0 42\n73 1 43"]) {
    assert.equal(workerSample("win32", raw, 73), null);
  }
});

test("host CPU uses elapsed time across uneven polls and can exceed one core", () => {
  const samples = [
    { atMs: 500, cpuMs: 12000, memMb: 4 },
    { atMs: 750, cpuMs: 12500, memMb: 8 },
    { atMs: 1500, cpuMs: 12500, memMb: 3 },
  ];
  assert.deepEqual(workerMetrics(samples, { cpuMs: 13000, memMb: 200 }), {
    samples: 3, cpu: { mean: 50, max: 200 }, memMb: { mean: 5, max: 8 },
  });
});

test("host metrics stay empty without a valid interval or across a CPU reset", () => {
  const a = { atMs: 500, cpuMs: 150, memMb: 4 };
  assert.equal(workerMetrics([], a), null);
  assert.equal(workerMetrics([a], a), null);
  assert.equal(workerMetrics([a, a], a), null);
  assert.equal(workerMetrics([a, { ...a, atMs: 1000, cpuMs: 0 }], a), null);
});

test("the engine host gets a separate resource row and missing readings stay blank", async (t) => {
  const worker = { samples: 4, cpu: { mean: 150, max: 200 }, memMb: { mean: 7, max: 9 } };
  const cells = [worker, null].map((reading, i) => ({
    kind: "ok", tracks: i + 1, routeProof: { pid: 73 }, verdict: { pass: true },
    metrics: { cpu: { Browser: { mean: 1 } }, worker: reading }, gpu: {}, perClip: [],
  }));
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ legs: [{ route: "engine", label: "leg", cells }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.doesNotMatch(table, /### Copy path stages/);
  assert.match(table, /CPU gpu % machine \| host CPU % of one core/);
  assert.match(table, /smooth .* 1\.0 \| — \| — \| 150\.0 \|/);
  assert.match(table, /leg \| 1 \| 73 \| 4 \| 150\.0 \| 200\.0 \| 7\.0 \| 9\.0/);
  assert.match(table, /leg \| 2 \| 73 \| — \| — \| — \| — \| —/);
});

const budgets = {
  preview: { sessions: { used: 2, limit: 3 } }, buffers: { used: 128, limit: 256 },
  reservedMiB: 635, holders: [{ kind: "proxy", mib: 635, threads: 2 }],
};
const stalled = { ...screenAt(), owner: "pixi", reason: "denied", yields: 1 };
const stage = { kind: "staged", view: "1", revision: "2", atMs: 10 };
const denial = (reason, detail, atMs) => ({
  ...stage, kind: "denied", atMs, reason: { admissionDenied: reason }, planDenial: { reason, detail },
});

test("settle keeps both resource refusals, their yield and the final budget separately", () => {
  const first = denial("resource", "Decoder memory asked=571 held=827 limit=1126", 12);
  const second = denial("resource", "Decoder memory asked=571 held=635 limit=1126", 18);
  const refused = { kind: "Refused", scope, worker: "7", atMs: 11, reason: first.reason, planDenial: first.planDenial };
  const yielded = { kind: "yielded", scope, reservedMiB: 827, holders: [], atMs: 13 };
  const events = [stage, refused, first, yielded, { ...stage, atMs: 15 }, { ...refused, atMs: 17, planDenial: second.planDenial }, second];
  const result = settleFailure({ events: [{ ...stage, atMs: 1 }, { ...first, atMs: 2 }, ...events] },
    { ...budgets, availability: "available", events: ["unrelated"] }, stalled, 10);
  assert.deepEqual(result, {
    kind: "unavailable",
    error: "denied resource — Decoder memory asked=571 held=635 limit=1126 (2 attempts, 1 yield)",
    settle: { events, attempts: 2, yields: 1, budgets, screen: stalled, availability: "available" },
  });
});

test("settle preserves skipped offers and the budgets at a retry without counting extra stages", () => {
  const skipped = { kind: "offerSkipped", scope, reason: "resource", asked: 5, held: 6, editor: 1, limit: 9, atMs: 13 };
  const wake = { kind: "wake", worker: "7", cause: "ledger", ...budgets, atMs: 14 };
  const events = [stage, denial("resource", "full", 12), skipped, wake, { ...stage, atMs: 15 }];
  const { settle } = settleFailure({ events }, budgets, stalled, stage.atMs);
  assert.deepEqual(settle.events, events);
  assert.equal(settle.attempts, 2);
  assert.equal(settle.yields, 0);
});

test("settle distinguishes session and area denials without counting a plan as a retry", () => {
  for (const [reason, detail] of [["sessions", "sessions asked=1 held=5 limit=5"], ["area", "area asked=4 held=12 limit=15"]]) {
    const denied = denial(reason, detail, 13);
    const events = [stage, { ...plan, atMs: 11 }, denied];
    const result = settleFailure({ events }, budgets, stalled, 0);
    assert.equal(result.error, `denied ${reason} — ${detail} (1 attempt, 0 yields)`);
    assert.deepEqual(result.settle.events, [stage, denied]);
    assert.equal(result.settle.availability, null);
  }
});

test("settle without a denial preserves failed and invalid rows or names the observed screen", () => {
  const events = [stage, { kind: "parked", reason: "hidden", atMs: 10 }, { kind: "resumed", atMs: 11 },
    { kind: "Invalid", atMs: 11, scope, reason: { kind: "graph" } },
    { kind: "failed", atMs: 12, cause: { message: "missing\nsource" } }];
  const result = settleFailure({ events }, budgets, stalled, 0);
  assert.deepEqual(result.settle.events, events);
  assert.equal(result.error, "failed missing source (1 attempt, 0 yields)");
  const waiting = { owner: "pixi", reason: "waiting" };
  assert.equal(settleFailure({ events: [] }, budgets, waiting, 0).error, "owner pixi (waiting) (0 attempts, 0 yields)");
  const failed = { kind: "failed", atMs: 12, cause: { kind: "Refused", planDenial: { reason: "area", detail: "full" } } };
  assert.match(settleFailure({ events: [stage, failed] }, budgets, stalled, 0).error, /failed area — full/);
  const retry = [stage, denial("resource", "stale", 11), { ...stage, atMs: 12 }];
  assert.match(settleFailure({ events: retry }, budgets, waiting, 0).error, /owner pixi.*2 attempts/);
  assert.equal(settleFailure({ events: [] }, budgets, undefined, 0).settle.screen, null);
});

test("settle retains the latest bounded history with full detail behind a short line", () => {
  const events = Array.from({ length: 513 }, (_, i) => denial("area", "x".repeat(500), i));
  const result = settleFailure({ events }, budgets, stalled, 0);
  assert.deepEqual(result.settle.events, events.slice(1));
  assert.ok(result.error.length < events.at(-1).planDenial.detail.length);
});

test("memory target takes only decimal integers in the shipped setting range", () => {
  const { min, max } = RESOURCE_MEMORY_RANGE;
  assert.equal(memoryTarget(undefined), null);
  for (const n of [min, min + 1, max]) {
    assert.doesNotThrow(() => memoryTarget(String(n)));
    assert.equal(memoryTarget(String(n)), n);
  }
  for (const v of ["", "-1", "1234.5", "1024.0", "1e4", "0x800", " 1024", String(min - 1), String(max + 1)])
    assert.throws(() => memoryTarget(v), /--memory-mib/);
});

test("invalid memory exits before any route launches", async (t) => {
  assert.match(await runCli(t, ["--route", "hw,engine", "--memory-mib"], 2), /--memory-mib.*integer/);
});

test("memory pin checks the reported target and requires an effective work share", () => {
  const effective = { memory_mib: 4096, work_mib: 1400 };
  for (const requestedMiB of [null, effective.memory_mib]) {
    assert.equal(memoryPinError({ requestedMiB, effective }), null);
    assert.match(memoryPinError({ requestedMiB, effective: null }), /did not report/);
    assert.match(memoryPinError({ requestedMiB, effective: { memory_mib: 4096 } }), /did not report/);
    assert.match(memoryPinError({ requestedMiB, effective: { work_mib: 1400 } }), /did not report/);
  }
  assert.match(memoryPinError({ requestedMiB: 8192, effective }), /requested 8192 MiB.*reports 4096 MiB/);
});

test("worker resource attribution follows the serving launch even with a later guard", () => {
  const events = [{ kind: "spawned", worker: "2", pid: 41 }, { kind: "spawned", worker: "1", pid: 73 },
    { kind: "Exit", worker: "2", pid: 73 }, plan];
  assert.equal(pinEngine({ events }, plan, {}).routeProof.pid, 41);
  const { pid } = pinEngine({ events: events.slice(1) }, plan, {}).routeProof;
  assert.equal(pid, null);
  assert.deepEqual(workerReport({ ...plan, pid }, { samples: 3 }), { worker: null, workerError: "no PID recorded for serving worker 2" });
  assert.equal(workerReport({ ...plan, pid: 41 }, null).worker, null);
  assert.match(workerReport({ ...plan, pid: 41 }, null).workerError, /incomplete/);
  assert.deepEqual(workerReport({ ...plan, pid: 41 }, { samples: 3 }), { worker: { samples: 3 } });
});

test("exit before or between the last poll and close discards earlier worker samples on every OS", () => {
  const a = { atMs: 100, cpuMs: 13, memMb: 10 };
  const b = { ...a, atMs: 600, cpuMs: 15 };
  for (const platform of ["linux", "darwin", "win32"]) {
    const gone = workerSample(platform, "", 41);
    assert.equal(workerMetrics([a, b], gone), null);
    assert.equal(workerMetrics([a, b, gone], b), null);
  }
  assert.equal(workerMetrics([a, b], a), null);
});

test("the sweep separates the pinned header from each effective target and retains unavailable detail", async (t) => {
  const denied = denial("sessions", "sessions asked=1 held=4 limit=4", 11);
  const rows = [
    { kind: "ok", verdict: { pass: true }, perClip: [], metrics: { cpu: {}, ...workerReport({ worker: "7", pid: null }) }, gpu: {} },
    settleFailure({ events: [stage, denied] }, budgets, stalled, 0),
    { kind: "invalid", error: "memory pin failed" },
  ];
  const cells = rows.map((row, i) => ({ ...row, tracks: i + 1,
    memory: { requestedMiB: 4096, effective: { memory_mib: i === 2 ? 2048 : 4096 } } }));
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ config: { memoryMiB: 4096 }, legs: [{ route: "engine", label: "leg", cells }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.match(table, /Memory target pinned at 4096 MiB/);
  assert.match(table, /verdict \| memory MiB/);
  assert.match(table, /smooth \| 4096 \|/);
  assert.match(table, /unavailable \| 4096 .*denied sessions — sessions asked=1 held=4 limit=4 \(1 attempt, 0 yields\)/);
  assert.match(table, /invalid \| 2048 .*memory pin failed/);
  assert.match(table, /no PID recorded for serving worker 7/);
  const sweep = table.split("### Track sweep")[1].split("###")[0].trim().split("\n");
  for (const row of sweep.slice(1)) assert.equal(row.split("|").length, sweep[0].split("|").length);
});

test("the sweep labels automatic memory with its app allocation on a Pixi leg", async (t) => {
  const cell = { kind: "unavailable", tracks: 1, error: "lane unavailable", memory: { requestedMiB: null, effective: { memory_mib: 3072 } } };
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ config: { memoryMiB: null }, legs: [{ route: "hw", label: "leg", cells: [cell] }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.match(table, /Memory target automatic/);
  assert.match(table, /unavailable \| 3072 \|/);
});

test("the sweep prints the last capacity detail for macOS resource and Windows session retries", async (t) => {
  const mac = { view: "1", revision: "3" };
  const win = { view: "1", revision: "7" };
  const resource = { admissionDenied: "resource" };
  const sessions = { admissionDenied: "sessions" };
  const host = { worker: "1" };
  const memory = (session, held, atMs) => ({
    kind: "capacityDenied", ...host, scope: { ...mac, session }, atMs, ...budgets, reservedMiB: held,
    holders: [{ kind: "proxy", mib: held, threads: 1 }],
    denial: { reason: "resource", detail: `Decoder memory asked=571 held=${held} limit=1126` },
  });
  const pool = (session, held, atMs) => ({
    kind: "capacityDenied", ...host, scope: { ...win, session }, atMs, ...budgets,
    preview: { sessions: { used: held, max: held } },
    denial: { reason: "sessions", detail: `sessions asked=1 held=${held} limit=${held}` },
  });
  const macEvents = [
    { kind: "staged", ...mac, atMs: 1798023835739.02 },
    memory("1", 827, 1798023835800),
    { kind: "Ended", ...host, scope: { ...mac, session: "1" }, reason: resource, atMs: 1798023835803.27 },
    { kind: "denied", ...mac, reason: resource, atMs: 1798023835811.82 },
    { kind: "yielded", scope: mac, preview: {}, buffers: {}, reservedMiB: 320, holders: [], atMs: 1798023835814.15 },
    { kind: "staged", ...mac, atMs: 1798023836240.65 },
    memory("2", 635, 1798023836260),
    { kind: "Ended", ...host, scope: { ...mac, session: "2" }, reason: resource, atMs: 1798023836263.81 },
    { kind: "denied", ...mac, reason: resource, atMs: 1798023836271.16 },
  ];
  const winEvents = [
    { kind: "staged", view: "1", revision: "5", atMs: 1798023871279.63 },
    { kind: "Ended", ...host, scope: { view: "1", revision: "5", session: "1" }, reason: "parked", atMs: 1798023871839.21 },
    { kind: "staged", ...win, atMs: 1798023871839.99 },
    pool("2", 6, 1798023871960),
    { kind: "Ended", ...host, scope: { ...win, session: "2" }, reason: sessions, atMs: 1798023871962.94 },
    { kind: "denied", ...win, reason: sessions, atMs: 1798023871967.02 },
    { kind: "staged", ...win, atMs: 1798023872017.59 },
    { kind: "yielded", scope: win, preview: {}, buffers: {}, reservedMiB: 304, holders: [], atMs: 1798023872018.00 },
    pool("3", 5, 1798023872209),
    { kind: "Ended", ...host, scope: { ...win, session: "3" }, reason: sessions, atMs: 1798023872211.98 },
    { kind: "denied", ...win, reason: sessions, atMs: 1798023872215.94 },
  ];
  const cells = [macEvents, winEvents].map((events, i) => ({
    tracks: i ? 6 : 1, ...settleFailure({ events }, budgets, stalled, events[0].atMs),
  }));
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json"
    ? JSON.stringify({ legs: [{ route: "engine", label: "leg", cells }] }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.match(table, /leg \| 1 \| unavailable .*denied resource — Decoder memory asked=571 held=635 limit=1126 \(2 attempts, 1 yield\)/);
  assert.match(table, /leg \| 6 \| unavailable .*denied sessions — sessions asked=1 held=5 limit=5 \(3 attempts, 1 yield\)/);
  assert.deepEqual(cells[0].settle.events, macEvents);
  assert.deepEqual(cells[1].settle.events, winEvents);
});

test("capacity detail belongs to the ending worker session and admission reason", () => {
  const reason = { admissionDenied: "area" };
  const question = { kind: "capacityDenied", ...attempt, atMs: 12, ...budgets, denial: { reason: "area", detail: "full" } };
  const end = { kind: "Ended", ...attempt, reason, atMs: 14 };
  const denied = { kind: "denied", view: scope.view, revision: scope.revision, reason, atMs: 15 };
  const explain = (events) => settleFailure({ events: [stage, plan, ...events] }, budgets, stalled, 0).error;
  assert.match(explain([question, end]), /Ended area — full/);
  assert.equal(explain([question, { ...end, kind: "Refused" }]), "Refused area (1 attempt, 0 yields)");
  const otherEnd = { ...end, reason: { admissionDenied: "sessions" } };
  assert.equal(explain([question, otherEnd, denied]), "denied area (1 attempt, 0 yields)");
  const refused = { ...denied, planDenial: { reason: "area", detail: "plan" } };
  assert.match(explain([question, end, refused]), /denied area — plan/);
  for (const change of [{ worker: "1" }, { scope: { ...scope, session: "4" } },
    { denial: { reason: "sessions", detail: "busy" } }]) {
    const other = { ...question, ...change };
    assert.match(explain([question, other, end, denied]), /denied area — full/);
    assert.equal(explain([other, end, denied]), "denied area (1 attempt, 0 yields)");
  }
  assert.equal(explain([question, end, { ...denied, revision: "9" }]), "denied area (1 attempt, 0 yields)");
  assert.match(explain([{ ...question, denial: { reason: "area", detail: "earlier" } }, question, end, denied]), /denied area — full/);
});

const timingUs = { count: 17, copy: { p50: 1250, p95: 2500, max: 8750 } };
const payloadBytes = 3 * 1024 ** 2 / 2;

function stageFixture() {
  const { capture, journal } = engineFixture();
  const base = 1n << 63n;
  const picture = (i) => ({ ...screenAt(i).picture, id: String(base + BigInt(i)) });
  capture.fps = 25;
  capture.startScreen.submitted = picture(1);
  capture.endScreen.submitted = picture(21);
  const stages = { preload: { rows: [], overwritten: 2 }, page: { rows: [], overwritten: 1 } };
  journal.overwritten = 3;
  journal.pictures = [];
  for (let i = 0; i <= 22; i++) {
    const p = picture(i);
    const atMs = 1000 * i;
    const cost = i === 0 || i === 22 ? 99 : i;
    journal.pictures.push({ ...attempt, id: p.id, publication: p, payloadBytes, pipeMs: cost, atMs, sending: atMs + 1,
      sent: atMs + 3, acknowledged: atMs + 61 });
    stages.preload.rows.unshift({ picture: p, received: atMs + 6, dequeued: atMs + 10,
      converting: atMs + 15, converted: atMs + 21, posted: atMs + 28 });
    stages.page.rows.unshift({ picture: p, arrived: atMs + 36, ...(i !== 7 && {
      tick: atMs + 45, drawing: atMs + 55, drawn: atMs + 66, updated: atMs + 78,
      rendering: atMs + 91, rendered: atMs + 91 + cost,
    }) });
  }
  return { capture, journal, stages, picture, summary: () => copyPathStages(capture, journal, stages, plan, timingUs) };
}

test("stage joins follow delivery across reversed arrivals, a superseded picture and colliding attempts", () => {
  const { capture, journal, stages, picture } = stageFixture();
  const row = journal.pictures[7];
  const epoch = row.publication.epoch;
  journal.pictures.push({ ...row, worker: "1" }, { ...row, scope: { ...scope, session: "4" } },
    { ...row, scope: { ...scope, view: "6" } }, { ...row, scope: { ...scope, revision: "5" } },
    ...[-1n, 1n].map((d) => ({ ...row, publication: { epoch: String(BigInt(epoch) + d) } })));
  const records = joinPictureStages(capture, journal.pictures, stages, plan);
  assert.deepEqual(records.map((r) => r.id), Array.from({ length: 21 }, (_, i) => picture(i + 1).id));
  for (const [i, r] of records.entries()) {
    const shown = i !== 6;
    const { ms, ...identity } = r;
    assert.deepEqual(identity, { ...attempt, epoch, id: picture(i + 1).id, payloadBytes, shown });
    assert.deepEqual(ms, {
      pipe: i + 1, main: 3, send: 2, transit: 3, queue: 4, imageData: 5, getVideoFrame: null, bitmap: 6,
      release: 7, handoff: 8, tickWait: shown ? 9 : null, beforeDraw: shown ? 10 : null,
      canvas: shown ? 11 : null, source: shown ? 12 : null, beforeRender: shown ? 13 : null,
      render: shown ? i + 1 : null, return: 55,
    });
  }
});

test("only the inclusive submitted range contributes, including unsampled submissions and real zero times", () => {
  const { capture, journal, stages, summary } = stageFixture();
  const result = summary();
  assert.deepEqual(result.overwritten, { main: 3, preload: 2, page: 1 });
  assert.equal(result.shown, 20);
  assert.equal(result.notShown, 1);
  assert.equal(result.frameMs, 40);
  assert.equal(result.byStage.getVideoFrame, null);
  assert.deepEqual(result.byStage.bitmap, { count: 21, p50: 6, p95: 6, max: 6 });
  assert.deepEqual(result.byStage.render, { count: 20, p50: 11, p95: 20, max: 21 });
  assert.equal(result.payloadMiB, 1.5);
  assert.deepEqual(result.byStage.readback, { count: timingUs.count, p50: 1.25, p95: 2.5, max: 8.75 });
  assert.deepEqual(result.byStage.pipe, { count: 21, p50: 11, p95: 20, max: 21 });
  assert.equal(result.pathP50Ms, 1.25 + 11 + 3 + 3 + 4 + 5 + 6 + 7 + 8 + 10 + 11 + 12 + 13 + 11);
  assert.equal(result.slackP50Ms, 9);
  assert.ok(!("sumP50Ms" in result));
  for (const r of stages.page.rows) r.rendered = r.rendering;
  assert.deepEqual(summary().byStage.render, { count: 20, p50: 0, p95: 0, max: 0 });
  assert.equal(copyPathStages(capture, journal, undefined, plan), null);
  journal.pictures = [];
  assert.equal(summary(), null);
});

test("shared conversion has its own input, and mismatched page or preload epochs cannot supply missing stages", () => {
  const { capture, journal, stages } = stageFixture();
  for (const p of journal.pictures) {
    p.payloadBytes = 0;
    delete p.pipeMs;
    delete p.sending;
    delete p.sent;
    delete p.acknowledged;
  }
  stages.page.rows[1].picture = { ...stages.page.rows[1].picture, epoch: "2" };
  stages.preload.rows[2].picture = { ...stages.preload.rows[2].picture, revision: "7" };
  const result = copyPathStages(capture, journal, stages, { ...plan, delivery: "shared-d3d11" }, timingUs);
  assert.equal(result.payloadMiB, 0);
  assert.equal(result.pathP50Ms, 1.25 + 4 + 5 + 6 + 7 + 8 + 10 + 11 + 12 + 13 + 11);
  for (const key of ["pipe", "main", "send", "transit", "imageData", "return"]) assert.equal(result.byStage[key], null);
  assert.deepEqual(result.byStage.getVideoFrame, { count: 20, p50: 5, p95: 5, max: 5 });
  assert.equal(result.byStage.handoff.count, 19);
  assert.equal(result.shown, 19);
  assert.equal(result.notShown, 2);
});

test("the stage table skips cells without evidence and leaves missing stages blank", async (t) => {
  const cell = { kind: "ok", tracks: 2, routeProof: { delivery: "bytes" }, verdict: { pass: true },
    metrics: { cpu: {} }, gpu: {}, perClip: [], engineStats: { copyPath: stageFixture().summary() } };
  const legs = [
    { route: "engine-copy", label: "copy", cells: [cell, { kind: "unavailable", tracks: 3, error: "unavailable" }] },
    { route: "hw", label: "pixi", cells: [{ ...cell, engineStats: null }] },
  ];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json" ? JSON.stringify({ legs }) : read(file, ...args));
  const output = await runCli(t, ["--report", "report.json"], 0);
  const sections = output.split("### Copy path stages");
  assert.equal(sections.length, 2);
  const table = sections[1].split("###")[0];
  assert.match(table, /tickWait is slack. Send is part of main. Return overlaps conversion/);
  const rows = table.split("\n").filter((line) => line.startsWith("|"));
  assert.equal(rows.length, 3);
  assert.match(rows[0], /MiB\/picture .*path p50 ms \| slack p50 ms \| frame ms \| readback \| pipe \| main \| send \| transit \| queue \| imageData \| getVideoFrame/);
  assert.equal(rows[1], "|" + "---|".repeat(rows[0].split("|").length - 2));
  assert.match(rows[2], /^\| copy \| 2 \| bytes \| 1\.50 \| 20 \| 1 \| 105\.25 \| 9\.00 \| 40\.00 \|/);
  assert.match(rows[2], /1\.25 \/ 2\.50 \/ 8\.75 \| 11\.00 \/ 20\.00 \/ 21\.00 \| 3\.00/);
  assert.match(rows[2], /5\.00 \/ 5\.00 \/ 5\.00 \|  \| 6\.00 \/ 6\.00 \/ 6\.00/);
  assert.match(rows[2], /11\.00 \/ 20\.00 \/ 21\.00/);
});

test("stage collection reads both processes once and preserves the engine's submitted samples", async () => {
  const { capture, journal, run } = engineFixture();
  capture.fps = 25;
  const expected = run();
  const stages = { preload: { rows: [] }, page: { rows: [] } };
  for (const [i, { screen: { submitted } }] of capture.samples.entries()) {
    journal.pictures[i].id = submitted.id;
    journal.pictures[i].payloadBytes = payloadBytes;
    stages.preload.rows.push({ picture: submitted, converting: i, converted: i + 2 });
    stages.page.rows.push({ picture: submitted, rendering: i, rendered: i + 3 });
  }
  const reads = [];
  const inspect = async () => { reads.push("main"); return journal; };
  const hook = { nativeVideoStages() { reads.push("page"); return stages; } };
  const page = { evaluate: (fn) => runInNewContext(`(${fn})()`, { window: { __weftcutTest: hook } }) };
  const result = await collectEngineWindow(page, inspect, capture, layers, plan);
  assert.deepEqual(reads.sort(), ["main", "page"]);
  assert.deepEqual(result, { ...expected, stats: { ...expected.stats, copyPath: copyPathStages(capture, journal, stages, plan, expected.stats.timingUs) } });
  assert.equal(result.stats.copyPath.shown, capture.samples.length);
  assert.equal(result.stats.copyPath.byStage.bitmap.p50, 2);
  assert.equal(result.stats.copyPath.byStage.render.p50, 3);
  capture.endScreen.waits++;
  assert.deepEqual(await collectEngineWindow(page, inspect, capture, layers, plan), run());
});

test("stage totals exclude send, return and slack while preserving real zeros and missing measurements", () => {
  const { capture, journal, stages, summary } = stageFixture();
  const before = summary();
  for (const row of journal.pictures) {
    row.sending -= 100;
    row.acknowledged += 200;
  }
  for (const row of stages.page.rows) {
    for (const name of ["tick", "drawing", "drawn", "updated", "rendering", "rendered"])
      if (name in row) row[name] += 300;
  }
  const after = summary();
  assert.equal(after.pathP50Ms, before.pathP50Ms);
  assert.equal(after.slackP50Ms, before.slackP50Ms + 300);
  assert.equal(after.byStage.send.p50, before.byStage.send.p50 + 100);
  assert.equal(after.byStage.return.p50, before.byStage.return.p50 + 200);
  for (const row of journal.pictures) row.pipeMs = 0;
  for (const row of stages.page.rows) row.tick = row.arrived;
  const zero = copyPathStages(capture, journal, stages, plan, { count: 1, copy: { p50: 0, p95: 0, max: 0 } });
  assert.equal(zero.byStage.readback.p50, 0);
  assert.equal(zero.byStage.pipe.p50, 0);
  assert.equal(zero.slackP50Ms, 0);
  stages.page.rows = [];
  const empty = copyPathStages(capture, journal, stages, plan, { count: 0, copy: { p50: null, p95: null, max: null } });
  assert.equal(empty.byStage.readback, null);
  assert.equal(empty.slackP50Ms, null);
});

test("the stage table reuses worker timing when reprinting a report without pipe data", async (t) => {
  const { readback, pipe, ...byStage } = stageFixture().summary().byStage;
  const copyPath = { frameMs: 40, shown: 20, notShown: 1, sumP50Ms: 159, byStage };
  const cell = { kind: "ok", tracks: 1, routeProof: { delivery: "bytes" }, verdict: { pass: true },
    metrics: { cpu: {} }, gpu: {}, perClip: [], engineStats: { copyPath, timingUs } };
  const legs = [{ route: "engine", label: "old", cells: [cell] }];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json" ? JSON.stringify({ legs }) : read(file, ...args));
  const output = await runCli(t, ["--report", "report.json"], 0);
  assert.doesNotMatch(output, /Baked Motifs|resident peak/);
  const table = output.split("### Copy path stages")[1].split("###")[0];
  assert.match(table, /readback \| pipe \| main/);
  assert.match(table, /bytes \| — \| 20 \| 1 \| 94\.25 \| 9\.00 \| 40\.00 \| 1\.25 \/ 2\.50 \/ 8\.75 \|  \| 3\.00/);
});

for (const [flag, max] of [["--software-threads", 16], ["--decoder-threads", 32]]) {
  for (const raw of [undefined, "0", String(max + 1), "-1", "1.5", "1e1", "x"]) {
    test(`${flag} rejects ${raw ?? "a missing argument"} before launch`, async (t) => {
      const args = ["--route", "engine,engine-copy", flag];
      if (raw !== undefined) args.push(raw);
      assert.match(await runCli(t, args, 2), new RegExp(`${flag}.*integer from 1 to ${max}`));
    });
  }
  for (const route of ["sw", "engine,hw", "webcodecs,engine-copy"]) {
    test(`${flag} rejects a sweep including Pixi (${route})`, async (t) => {
      assert.match(await runCli(t, ["--route", route, flag, "1"], 2), new RegExp(`${flag}.*engine`));
    });
  }
}

test("both engine routes pass thread preflight together before the build check", async (t) => {
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (file) => !file.endsWith("index.js") && exists(file));
  const args = ["--route", "engine,engine-copy", "--software-threads", "4", "--decoder-threads", "3"];
  assert.match(await runCli(t, args, 2), /no built app/);
});

test("thread flags set independent engine launch variables and keep the numeric requests", async () => {
  assert.deepEqual(await threadTargets([], false), { requested: {}, env: {} });
  const software = await threadTargets(["--software-threads", "1"], true);
  assert.deepEqual(software, { requested: { softwareThreads: 1 }, env: { WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS: "1" } });
  const decoder = await threadTargets(["--decoder-threads", "1"], true);
  assert.deepEqual(decoder, { requested: { decoderThreads: 1 }, env: { WEFTCUT_E2E_VIDEO_DECODER_THREADS: "1" } });
  const both = await threadTargets(["--decoder-threads", "32", "--software-threads", "16"], true);
  assert.deepEqual(both.requested, { softwareThreads: 16, decoderThreads: 32 });
  for (const [route, mode] of [["engine", "viewer"], ["engine-copy", "copy"]]) {
    assert.deepEqual(engineRoute(route, "win32", "0", undefined, both).env, {
      WEFTCUT_NATIVE_VIDEO: mode, WEFTCUT_E2E_VIDEO_LEAD: "0",
      ...(mode === "copy" && { WEFTCUT_FORCE_HW_LANE: "software" }),
      WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS: "16", WEFTCUT_E2E_VIDEO_DECODER_THREADS: "32",
    });
  }
});

test("the serving launch and granted plan prove the cell independently of clip count and later attempts", () => {
  const { journal, capture } = engineFixture();
  journal.leadFrames = 0;
  journal.events.unshift({ kind: "spawned", worker: "1", pid: 7 },
    { kind: "spawned", worker: plan.worker, pid: 8 });
  journal.events.push({ kind: "spawned", worker: "3", pid: 9 },
    { ...plan, scope: { ...scope, session: "4" }, softwareThreads: 5, decoderThreads: 1 });
  for (const [slots, granted] of [[0, 0], [1, 1], [5, 3]]) {
    journal.events[2] = { ...plan, slots, softwareThreads: 4, decoderThreads: granted };
    const serving = enginePlan(journal.events, capture.startScreen.submitted, layers);
    for (const requested of [{}, { softwareThreads: 4 }, { decoderThreads: 3 }, { softwareThreads: 4, decoderThreads: 3 }]) {
      const cell = pinEngine(journal, serving, requested);
      assert.equal(cell.kind, "ok");
      assert.deepEqual(cell.routeProof, { ...plan, pid: 8, leadFrames: 0, softwareThreads: 4, slots, decoderThreads: granted });
    }
  }
});

test("thread mismatches invalidate the cell and retain the actual launch and grant", () => {
  const journal = { events: [{ kind: "spawned", worker: plan.worker, softwareThreads: 4 }] };
  const actual = { ...plan, slots: 3, softwareThreads: 4, decoderThreads: 2 };
  const pin = (requested, quote = actual) => {
    const cell = pinEngine(journal, quote, requested);
    assert.equal(cell.kind, "invalid");
    assert.equal(cell.routeProof.softwareThreads, quote.softwareThreads ?? null);
    assert.equal(cell.routeProof.decoderThreads, quote.decoderThreads ?? null);
    return cell.error;
  };
  assert.match(pin({ decoderThreads: 1 }), /decoder threads requested 1 .*expected 1.*granted 2/);
  assert.match(pin({ decoderThreads: 7 }), /decoder threads requested 7 .*expected 3.*granted 2/);
  assert.match(pin({ softwareThreads: 6 }), /software threads requested 6.*granted 4/);
  const both = pin({ softwareThreads: 6, decoderThreads: 7 });
  assert.match(both, /requested 6.*granted 4/);
  assert.match(both, /requested 7.*granted 2/);
  for (const slots of [undefined, -1, 2.5])
    assert.match(pin({ decoderThreads: 2 }, { ...actual, slots }), /without a slot count/);
  assert.match(pin({ decoderThreads: 2 }, { ...actual, decoderThreads: undefined }), /granted unknown/);
  assert.match(pin({ softwareThreads: 4 }, { ...actual, softwareThreads: undefined }), /granted unknown/);
});

test("loading the desktop policy preserves the app launch environment", async (t) => {
  const env = { ...process.env };
  delete env.NODE_ENV;
  t.mock.property(process, "env", env);
  await threadTargets(["--software-threads", "2"], true);
  assert.equal(env.NODE_ENV, undefined);
  env.NODE_ENV = "";
  await threadTargets(["--decoder-threads", "2"], true);
  assert.equal(env.NODE_ENV, "");
});

test("each engine route proves both submitted axes and rejects silent full resolution", () => {
  const { journal } = engineFixture();
  for (const [route, platform] of [["engine-copy", "linux"], ["engine", "darwin"], ["engine", "win32"]]) {
    const spec = engineRoute(route, platform);
    const serving = { ...plan, delivery: spec.delivery, width: 1920, height: 1080 };
    for (const [resolution, width, height] of [["full", 1920, 1080], ["half", 960, 540], ["quarter", 480, 270]]) {
      const pin = (picture, settings = spec, threads = {}) =>
        pinViewer(journal, serving, threads, settings, picture, 1920, 1080, playbackDivisor(resolution));
      const ok = pin({ width, height });
      assert.equal(ok.kind, "ok");
      assert.equal(ok.routeProof.width, width);
      assert.equal(ok.routeProof.height, height);
      assert.equal(pin({ width, height }, spec, { decoderThreads: 3 }).kind, "invalid");
      assert.equal(pin({ width, height }, { delivery: "other" }).kind, "unavailable");
      for (const picture of [{ width: width + 1, height }, { width, height: height + 1 }, {},
        ...(resolution === "full" ? [] : [{ width: 1920, height: 1080 }])]) {
        const bad = pin(picture);
        assert.equal(bad.kind, "unavailable");
        assert.equal(bad.routeProof.width, picture.width);
        assert.equal(bad.routeProof.height, picture.height);
        assert.equal(bad.error, `expected ${width}x${height}, submitted ${picture.width}x${picture.height}`);
      }
    }
  }
});

for (const args of [[], ["eighth"]]) {
  test(`playback resolution ${args[0] ?? "missing"} fails preflight`, async t => {
    assert.match(await runCli(t, ["--route", "engine", "--playback-resolution", ...args], 2), /--playback-resolution.*full, half or quarter/);
  });
}

test("a forced Windows lane measures only the software substitutions proved by the serving decision", () => {
  const delivery = "shared-d3d11";
  const hardware = engineRoute("engine", "win32", undefined, "d3d11va");
  const picture = { ...screenAt().picture, delivery, width: 320, height: 180 };
  const shared = { ...plan, delivery, clips: [
    { ...plan.clips[0], mediaId: "sw:b" }, { ...plan.clips[1], mediaId: "file", lane: "d3d11va" },
  ] };
  const serving = { kind: "serving", atMs: 15, scope };
  const degrade = { bounds: ["sessions"], asked: { sessions: 2, area: 30 },
    limits: { sessions: 1, area: 30 }, layerIds: ["b"] };
  const pin = (...events) => pinViewer({ events }, enginePlan(events, picture, layers),
    {}, hardware, picture, picture.width, picture.height, 1);
  const measured = pin(shared, { ...serving, degrade });
  assert.equal(measured.kind, "ok");
  assert.deepEqual(measured.routeProof.degrade, degrade);
  assert.deepEqual(measured.routeProof.clips, shared.clips);
  const repeated = { ...shared, clips: shared.clips.map(c => ({ ...c, mediaId: "sw:" + c.layerId, lane: "sw" })) };
  const both = { ...degrade, layerIds: layers };
  assert.equal(pin(repeated, { ...serving, degrade }).kind, "unavailable");
  assert.equal(pin(repeated, { ...serving, degrade: both }).kind, "ok");
  assert.equal(pin(shared, { ...serving, degrade }, serving).kind, "unavailable");
  assert.equal(pin(shared, { ...serving, degrade: { ...degrade, layerIds: ["a"] } }).kind, "unavailable");
  const wrongLane = { ...shared, clips: [{ ...shared.clips[0], lane: "nvdec" }, shared.clips[1]] };
  assert.equal(pin(wrongLane, { ...serving, degrade }).kind, "unavailable");
  assert.match(enginePinError({ ...repeated, degrade: both }, { ...hardware, forcedLane: "nvdec" }), /nvdec unavailable/);
});

const motif = {
  width: 1920, height: 1080, fps: 30, content: "sparse", playbackResolution: "half", count: 1,
  motifId: "wave", frameCount: motifFrames, start: 30, end: 600, lanes: [{ first: 0, ids: ["first", "repeat"] }]
};
const sequences = {
  pictureBytes: "1200", pictureLead: 4, pictureBehind: 0,
  layers: motif.lanes[0].ids.map(layerId => ({ layerId, key: "7", width: motif.width, height: motif.height, frames: motifFrames }))
};

test("Motif and track counts are independent except for an empty cell", () => {
  assert.deepEqual(motifOptions([], null), { layers: [0], content: "sparse", fps: 30 });
  assert.deepEqual(motifOptions(["--motifs", "1,3", "--motif-content", "dense", "--fps", "60"], [0, 1]),
    { layers: [1, 3], content: "dense", fps: 60 });
  assert.deepEqual(motifOptions(["--motifs", "0,1"], [1]).layers, [0, 1]);
  for (const n of ["", "0,", "-1", "1.5", "1e2", "9007199254740992"])
    assert.throws(() => motifOptions(["--motifs", n], [1]), /--motifs/);
  for (const n of [0, -1, NaN, 0.5]) assert.throws(() => motifOptions(["--motifs", "0,1"], [1, n]), /--tracks/);
  assert.throws(() => motifOptions(["--motif-content", "blank"]), /content/);
  assert.throws(() => motifOptions(["--fps", "24"]), /fps/);
});

test("picture sweeps pass both zero and positive values through the engine environment", async () => {
  assert.deepEqual(await pictureTargets([], false), { requested: {}, env: {} });
  for (const [lead, behind] of [[0, 4], [8, 0]]) {
    const args = ["--picture-lead", String(lead), "--picture-behind", String(behind)];
    const result = await pictureTargets(args, true);
    assert.deepEqual(result.requested, { pictureLead: lead, pictureBehind: behind });
    assert.deepEqual(result.env, { WEFTCUT_E2E_VIDEO_PICTURE_LEAD: String(lead), WEFTCUT_E2E_VIDEO_PICTURE_BEHIND: String(behind) });
  }
  for (const flag of ["--picture-lead", "--picture-behind"]) {
    await assert.rejects(pictureTargets([flag, "2"], false), /engine/);
    await assert.rejects(pictureTargets([flag], true), /u32/);
    await assert.rejects(pictureTargets([flag, "-1"], true), /u32/);
  }
});

test("picture sweeps cannot silently run without a Motif plan", async t => {
  assert.match(await runCli(t, ["--route", "engine", "--picture-behind", "0"], 2), /require Motif/);
});

test("zero tracks with a Motif skips both media and ffprobe preflight", async t => {
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", path => path.endsWith("index.js") || exists(path));
  assert.match(await runCli(t, ["--motifs", "1", "--tracks", "0", "--codec", "absent", "--route", "unknown"], 2), /unknown route/);
  assert.equal(checkRoute([], hw).unavailable, false);
});

test("zero tracks still requires a known composition size", async t => {
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", path => path.endsWith("index.js") || exists(path));
  assert.match(await runCli(t, ["--motifs", "1", "--tracks", "0", "--resolution", "bad"], 2), /unknown resolution/);
});

function raster(content, frame, width = 320, height = 180) {
  const image = new PNG({ width, height });
  drawMotif(image.data, width, height, frame, content === "dense");
  return image;
}

for (const content of ["dense", "sparse"]) {
  test(`${content} project page regenerates identical pixels after an out-of-order seek`, () => {
    const { manifest, html } = motifPackage({ ...motif, content, width: 320, height: 180 });
    assert.deepEqual(manifest.size, [320, 180]);
    assert.equal(manifest.content_duration_s * motif.fps, motifFrames);
    let definition, pixels;
    const context = { createImageData: (width, height) => new PNG({ width, height }), putImageData: img => { pixels = img.data; } };
    runInNewContext(html.split("<script>")[1].split("</script>")[0], {
      document: { querySelector: () => ({ getContext: () => context }) }, motif: { define: d => { definition = d; } },
    });
    for (const frame of [7, 11, 0, 7]) {
      definition.frame(frame / motif.fps, { frame });
      assert.deepEqual(pixels, raster(content, frame).data);
    }
    const a = raster(content, 7).data, b = raster(content, 8).data;
    const dirty = Buffer.alloc(a.length, 123);
    drawMotif(dirty, 320, 180, 7, content === "dense");
    assert.ok(dirty.equals(a));
    assert.notDeepEqual(a, b);
    let empty = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (a[i + 3] === 0) empty++;
      if (content === "dense") {
        assert.equal(a[i + 3], 255);
        assert.ok(!a.subarray(i, i + 4).equals(b.subarray(i, i + 4)));
      }
    }
    if (content === "sparse") assert.ok(empty > a.length / 8 && empty < a.length / 4);
  });

  test(`${content} marker survives scaling and rejects a blank or held picture even over changing video`, async () => {
    const a = shot(raster(content, 0));
    const b = shot(raster(content, motifFrames - 1, 640, 360));
    assert.deepEqual(await motifScreen(a, b, assert.fail), { before: { frame: 0 }, after: { frame: motifFrames - 1 }, error: null });
    const held = raster(content, 0);
    held.data[0] ^= 255;
    assert.match((await motifScreen(a, shot(held), () => a)).error, /held/);
    assert.equal((await motifScreen(a, a, () => b)).error, null);
    for (const bad of [{ error: "absent" }, { png: Buffer.from("bad") }, shot(new PNG({ width: 320, height: 180 })),
    shot(raster(content, motifFrames)), shot(fixture(0))]) {
      assert.ok((await motifScreen(a, bad, assert.fail)).error);
      assert.ok((await motifScreen(bad, b, assert.fail)).error);
    }
  });
}

test("a control consumes no video slot and a failure or a gap ends the smooth prefix", () => {
  const ok = tracks => ({ tracks, kind: "ok", verdict: { pass: true } });
  assert.equal(smoothTrackCeiling([ok(0), ok(1), ok(2)]), 2);
  assert.equal(smoothTrackCeiling([ok(1), ok(3)]), 1);
  assert.equal(smoothTrackCeiling([ok(1), { kind: "invalid" }]), 1);
  assert.equal(smoothTrackCeiling([{ ...ok(0), verdict: { pass: false } }, ok(1)]), 0);
});

test("only Motif cells reserve an empty seek primer beyond the picture lead", () => {
  assert.equal(motifCell({ count: 0 }, 25), null);
  for (const fps of [30, 60]) {
    assert.equal(motifCell({ count: 1, fps }, 25).start, fps);
    const cell = motifCell({ count: 1, fps }, 25, 2 * fps);
    assert.ok(cell.start > 2 * fps);
    assert.equal(cell.start % 3, 0);
    assert.ok(cell.end > cell.start + (25 + 2) * fps);
  }
});

test("one directory covers all staggered lanes with integral frame boundaries at both rates", () => {
  for (const fps of [30, 60]) {
    const lanes = motifLayout({ ...motif, fps, count: 3 });
    assert.equal(new Set(lanes.map(l => l[0])).size, 3);
    assert.equal(lanes[0][0], motif.start);
    for (const starts of lanes) {
      assert.ok(starts[0] < motif.start + fps * 2);
      for (const [index, frame] of starts.entries()) {
        assert.equal(frame, starts[0] + index * motifFrames);
        assert.ok(Number.isInteger(frame * 1e6 / fps));
      }
      assert.ok(starts.at(-1) < motif.end && starts.at(-1) + motifFrames >= motif.end);
    }
  }
});

test("disk check protects the margin before any edit and charges only one bake", async t => {
  const raw = motif.width * motif.height * motifFrames * 4;
  const { minimum } = motifDisk(motif, { bsize: 4096, bavail: raw });
  assert.ok(minimum > raw);
  assert.deepEqual(motifDisk({ ...motif, count: 5 }, { bsize: 2, bavail: minimum / 2 }), { minimum, available: minimum });
  t.mock.method(fs, "statfsSync", () => ({ bsize: 1, bavail: minimum - 1 }));
  await assert.rejects(bakeMotif({ evaluate: assert.fail }, "project", motif), /disk needs/);
});

test("the project bakes one full sequence explicitly, clears L0 and totals its actual files", async t => {
  t.mock.method(fs, "statfsSync", () => ({ bsize: 4096, bavail: 2 ** 25 }));
  const files = [];
  t.mock.method(fs, "statSync", file => { files.push(file); return { size: files.length }; });
  const calls = [], tracks = [], events = [];
  let prepared = false, stalled = false, now = 0;
  const invoke = async (cmd, args) => {
    events.push(cmd);
    if (cmd === "motif_bake_snapshot") {
      const phase = prepared ? "ready" : "baking";
      prepared = !stalled;
      return { statuses: { saved: { phase } } };
    }
    if (cmd === "create_motif") {
      assert.equal(args.source.kind, "empty");
      assert.deepEqual(Array.from(args.source.files, f => f.path), ["manifest.json", "index.html"]);
      return { motif_id: "wave" };
    }
    if (cmd === "add_track") { tracks.push({ layers: [] }); return tracks.length; }
    if (cmd === "add_motif") {
      calls.push(args);
      const id = "id" + calls.length;
      tracks[args.trackId - 1].layers.push({ id });
      return id;
    }
  };
  let count = motifFrames;
  const root = { tracks, width: motif.width, height: motif.height, fps_num: motif.fps, fps_den: 1 };
  const hook = {
    projectStoreSummary: () => ({ root_id: "c", compositions: { c: root } }),
    cacheKeyForLayer: () => "saved",
    prebakeLayerAndWait: ({ layerId, expectedFrames }) => {
      assert.equal(layerId, "id1");
      assert.equal(expectedFrames, motifFrames);
      events.push("bake");
      return { hashDir: "saved", frameCount: count };
    },
    clearMotifCacheKey: key => events.push("clear " + key),
  };
  const page = {
    evaluate: (fn, arg) => runInNewContext(`(${fn})(arg)`, {
      arg, performance: { now: () => now },
      requestAnimationFrame(cb) {
        assert.ok(now < 1e6);
        now += 100_000;
        cb();
      },
      window: { api: { backend: { invoke } }, __weftcutTest: hook },
    })
  };
  const m = { ...motif, count: 2 };
  await bakeMotif(page, "project", m);
  assert.deepEqual(events.slice(0, 2), ["create_motif", "add_track"]);
  assert.deepEqual(events.slice(-4), ["bake", "motif_bake_snapshot", "motif_bake_snapshot", "clear saved"]);
  assert.equal(events.filter(e => e === "bake").length, 1);
  assert.equal(m.lanes.length, m.count);
  assert.equal(m.motifId, "wave");
  for (const [i, starts] of motifLayout(m).entries()) {
    assert.deepEqual(Array.from(m.lanes[i].ids), tracks[i].layers.map(l => l.id));
    assert.deepEqual(calls.filter(c => c.trackId === i + 1).map(c => [c.motifId, c.tStartUs, c.tEndUs]),
      starts.map(f => ["wave", f * 1e6 / m.fps, (f + motifFrames) * 1e6 / m.fps]));
  }
  assert.deepEqual(files.map(f => f.split(/[\\/]/).at(-1)), Array.from({ length: motifFrames }, (_, i) => i + ".wfrm"));
  assert.equal(m.bytes, motifFrames * (motifFrames + 1) / 2);
  count++;
  tracks.length = calls.length = 0;
  await assert.rejects(bakeMotif(page, "project", m), /unexpected bake/);
  for (const field of ["width", "height", "fps_num", "fps_den"]) {
    const actual = root[field];
    root[field]++;
    await assert.rejects(bakeMotif(page, "project", m), /composition/);
    root[field] = actual;
  }
  tracks.length = calls.length = 0;
  count = motifFrames;
  stalled = true;
  prepared = false;
  await assert.rejects(bakeMotif(page, "project", m), /inventory/);
  hook.cacheKeyForLayer = () => null;
  await assert.rejects(bakeMotif(page, "project", m), /placements/);
  hook.cacheKeyForLayer = () => "saved";
  root.tracks = [];
  await assert.rejects(bakeMotif(page, "project", m), /placements/);
});

test("every repeat must be staged under the shared key and the serving plan must prove both distances", () => {
  assert.equal(sequenceError({ sequences }, motif, sequences), null);
  const [first, last] = sequences.layers;
  for (const broken of [null, { ...sequences, pictureBytes: "0" }, { ...sequences, layers: [first] },
    { ...sequences, layers: [...sequences.layers, first] }, { ...sequences, layers: [last, last] },
    ...["width", "height", "frames", "key", "layerId"].map(k => ({ ...sequences, layers: [first, { ...last, [k]: "other" }] }))])
    assert.match(sequenceError({ sequences: broken }, motif, {}), /placements/);
  for (const key of ["pictureLead", "pictureBehind"]) {
    assert.match(sequenceError({ sequences }, motif, { [key]: 3 }), new RegExp(key));
    assert.match(sequenceError({ sequences: { ...sequences, [key]: undefined } }, motif, {}), new RegExp(key));
  }
});

const arrival = (n, margin) => ({
  firstUse: String(n), key: "7", frame: n % motifFrames, margin: String(margin),
  totalUs: String(n * 10), file: { waitUs: String(n), readUs: String(n * 2) }, uploadUs: String(n * 3)
});
const inputs = (...arrivals) => ({ arrivals, peak: 2, hits: 0, drawn: 1, overflow: false });

test("request tails, signed margins, peak and cache hits count individual uploads across publications", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ inputs: inputs(arrival(i + 1, i - 3), null) }));
  rows[2].inputs.peak = 9;
  assert.deepEqual(motifCosts(rows, sequences), {
    pictureBytes: sequences.pictureBytes, uploads: 100, reads: 100, peak: 9,
    totalUs: { p50: 500, p99: 990, max: 1000 }, waitUs: { p50: 50, p99: 99, max: 100 },
    readUs: { p50: 100, p99: 198, max: 200 }, uploadUs: { p50: 150, p99: 297, max: 300 }, margin: { p1: -3, p50: 46, late: 3 },
  });
  const cached = { ...arrival(7, 0), file: null };
  const costs = motifCosts([{ inputs: inputs(cached, arrival(0, -1)) }], sequences);
  assert.equal(costs.reads, 1);
  assert.equal(costs.uploads, 2);
  assert.deepEqual(costs.waitUs, { p50: 0, p99: 0, max: 0 });
  assert.equal(motifCosts([{ inputs: inputs(cached) }], sequences).waitUs.max, null);
  for (const bad of [[], [{}], [{ inputs: { ...inputs(), drawn: 0 } }], [{ inputs: { ...inputs(), overflow: true } }]])
    assert.match(motifCosts(bad, sequences).error, /evidence/);
});

test("a late supplied picture is stale on a video-free grid and a held overlay fails even with correct video", () => {
  for (const video of [false, true]) {
    const { journal, capture } = engineFixture();
    const staged = { ...plan, sequences, clips: video ? plan.clips : [] };
    journal.events[0] = staged;
    const run = () => engineWindow(capture, journal, video ? layers : [], staged, motif);
    for (const row of journal.pictures) row.inputs = inputs(arrival(1, 0));
    journal.pictures[0].inputs = inputs(arrival(2, -1));
    journal.pictures.push({ ...journal.pictures[1], worker: "other", inputs: null });
    const healthy = run();
    assert.equal(healthy.error, null);
    assert.equal(measure(healthy.samples).staleFrames, 0);
    assert.equal(healthy.stats.motif.margin.late, 0);
    capture.samples[1].screen = screenAt(0);
    journal.pictures[2].inputs = inputs(arrival(1, -1));
    const result = run();
    assert.equal(result.stats.motif.margin.late, 1);
    const score = measure(result.samples);
    assert.equal(score.staleFrames, 1);
    assert.equal(score.missedShare, (1 + score.skippedFrames) / score.totalFrames);
    assert.ok(score.distinctPicturesPerSecond > 0);
    capture.samples[1].screen.owner = "pixi";
    assert.match(run().error, /pixi/);
    capture.samples[1].screen = screenAt(1);
    journal.events[0] = { ...staged, sequences: null };
    assert.match(run().error, /placements/);
    journal.events[0] = staged;
    journal.pictures[1].inputs = null;
    assert.match(run().error, /evidence/);
  }
});

test("a held overlay misses the second 60 Hz tick even when the 30 Hz video PTS is still correct", () => {
  const samples = [0, 1, 2].map(frame => ({
    atMs: frame * 1000 / 60, playheadFrame: frame, motifFrames: [frame],
    visible: [{ layerId: "video", sourceUs: Math.round(Math.floor(frame / 2) * 1e6 / 30) }],
  }));
  const score = () => measureVisibleFrames(samples, { compositionRate: { num: 60, den: 1 }, sourceRate: { num: 30, den: 1 } });
  assert.equal(score().missedShare, 0);
  samples[1].motifFrames = [0];
  assert.equal(score().missedShare, 1 / 3);
});

const reader = { scaleDiv: 2, reads: { texture: 3, utility: 2 }, misses: 1, fallbacks: 1, stages: { decodeMs: 4 } };
const baseline = { ...reader, reads: { texture: 3, utility: 1 } };
function pixiCapture() {
  const samples = [motifFrames - 1, motifFrames, motifFrames + 1].map((playheadFrame, i) => ({
    ...sample(i, playheadFrame, Math.round(playheadFrame * 1e6 / 30)),
    motifs: [{
      motifId: motif.motifId, layerId: i ? "repeat" : "first",
      targetFrame: playheadFrame % motifFrames, boundFrame: playheadFrame % motifFrames, shownFrame: playheadFrame % motifFrames
    }],
  }));
  return { samples, endPerf: { motifReader: reader }, routeDrift: [], liveCaptures: 0 };
}

test("Pixi scores the bound picture of the active repeat and refuses captures, misses, stale read counts and scale drift", () => {
  const probe = (capture, base = baseline, div = 2) => {
    const proof = pixiMotifProof(capture, motif, base, div);
    return { ...cellValidity(capture.routeDrift), proof, score: measure(capture.samples) };
  };
  const good = probe(pixiCapture());
  assert.equal(good.kind, "ok");
  assert.equal(good.score.missedShare, 0);
  assert.deepEqual(good.proof, { scaleDiv: 2, reads: 1, liveCaptures: 0 });
  for (const patch of [{ layerId: "first" }, { shownFrame: null }, { boundFrame: null }, { shownFrame: 1, boundFrame: 1 }, { motifId: "other" }]) {
    const capture = pixiCapture();
    Object.assign(capture.samples[1].motifs[0], patch);
    assert.equal(probe(capture).score.staleFrames, 1);
  }
  const empty = pixiCapture();
  for (const s of empty.samples) s.motifs = [];
  for (const result of [probe(empty), probe(pixiCapture(), reader), probe(pixiCapture(), baseline, 1),
  probe(pixiCapture(), { ...baseline, misses: 0 }), probe({ ...pixiCapture(), liveCaptures: 1 })])
    assert.equal(result.kind, "invalid");
});

test("the page catches a transient Motif divisor change and keeps the live capture witness at close", () => {
  let next;
  const row = pixiCapture().samples[1];
  let scaleDiv = 2;
  const page = {
    window: {
      __weftcutMotifPerf: { renders: 0 }, __weftcutTest: {
        previewResourceProbe: () => ({ tickPositionUs: 0 }),
        compositorPerfSnapshot: () => ({ motifs: row.motifs, motifReader: { ...reader, scaleDiv } }),
      }
    }, requestAnimationFrame: cb => { next = cb; }, cancelAnimationFrame() { }, performance
  };
  runInNewContext(`(${startVisibleFrameSampler})({pre:[], fps:30, nativeOnly:false, motifDivisor:2})`, page);
  scaleDiv = 1;
  next();
  page.window.__weftcutMotifPerf.renders++;
  scaleDiv = 2;
  const capture = page.window.__pbperfVisibleFrames();
  assert.equal(capture.liveCaptures, 1);
  assert.equal(capture.samples[0].motifs, row.motifs);
  assert.match(capture.routeDrift.join(), /scale/);
});

test("seeks measure to exact submission and require the very same worker's pre-draw hit count", async () => {
  let now = 0, at = 0, id = 0, tick = 0;
  const pictures = [], rows = [], positions = [];
  const page = {
    performance: { timeOrigin: 100, now: () => now }, requestAnimationFrame(cb) { now += 5; tick++; cb(); },
    window: {
      __weftcutTest: {
        transportSeekUs(us) { at = us; id++; positions.push(Math.round(at * 30 / 1e6)); tick = 0; },
        nativeVideoScreen() {
          const frame = positions.at(-1);
          const s = screenAt(frame);
          const p = s.submitted;
          p.id = String(id);
          s.tick.playing = tick === 1;
          if (tick === 2) s.tick.outcome = "late";
          if (tick === 3) s.tick.picture = { id: "held" };
          if (tick === 4) p.positionUs = "wrong";
          if (tick === 5) s.owner = "pixi";
          if (tick === 7) {
            pictures.push({
              ...attempt, id: p.id, publication: { epoch: p.epoch, index: String(frame) },
              inputs: { ...inputs(), hits: id % 3 === 0 ? 1 : 0 }
            });
            rows.push({ picture: p, rendered: 100 + now - 1 });
          }
          return s;
        },
        previewResourceProbe: () => ({ positionUs: tick === 6 ? -1 : at }),
        nativeVideoStages: () => ({ page: { rows } }),
      }
    }, motif
  };
  const seeks = await runInNewContext(`(${pausedMotifSeeks})(motif)`, page);
  assert.equal(seeks.length, 6);
  for (let i = 0; i < 3; i++) {
    const [primer, cold, warm] = positions.slice(i * 3);
    assert.equal(primer, 0);
    assert.ok(cold > motif.start + motifFrames && cold < motif.start + 2 * motifFrames);
    assert.equal(warm - cold, motifFrames);
    assert.equal(seeks[i * 2].kind, "cold");
    assert.equal(seeks[i * 2 + 1].kind, "resident");
  }
  assert.equal(new Set(seeks.map(s => s.frame)).size, 6);
  assert.equal(seekCosts(seeks, pictures, plan).cold.median, 34);
  for (const [i, s] of seeks.entries()) s.rendered = s.start + [7, 9, 5, 1, 8, 3][i];
  const costs = seekCosts(seeks, pictures, plan);
  assert.deepEqual(costs.cold, { median: 7, max: 8 });
  assert.deepEqual(costs.resident, { median: 3, max: 9 });
  for (const patch of [{ worker: "other" }, { scope: { ...scope, session: "other" } }, { id: "other" },
  { publication: { ...pictures[1].publication, epoch: "other" } }, { publication: { ...pictures[1].publication, index: "-1" } },
  { inputs: { drawn: 0, hits: 0 } }, { inputs: { drawn: 2, hits: 1 } }])
    assert.match(seekCosts(seeks, [{ ...pictures[1], ...patch }, ...pictures.slice(2)], plan).error, /cold/);
  pictures[2].inputs.drawn = 2;
  assert.match(seekCosts(seeks, pictures, plan).error, /resident/);
  for (const rendered of [undefined, seeks[0].start - 1]) {
    seeks[0].rendered = rendered;
    assert.match(seekCosts(seeks, pictures, plan).error, /cold/);
  }
  page.window.__weftcutTest.nativeVideoScreen = () => null;
  page.requestAnimationFrame = cb => {
    assert.ok(now < 1e6);
    now += 100_000;
    cb();
  };
  await assert.rejects(runInNewContext(`(${pausedMotifSeeks})(motif)`, page), /no exact paused/);
});

test("Motif reports print the actual workload, both seek classes, all stage tails and Pixi reader evidence", async t => {
  const common = { kind: "ok", tracks: 0, motif: { ...motif, bytes: 77 }, verdict: { pass: true }, metrics: { cpu: {} }, gpu: {}, perClip: [] };
  const costs = motifCosts([{ inputs: inputs(arrival(1, -1)) }], sequences);
  const seekMs = { cold: { median: 10, max: 20 }, resident: { median: 1, max: 2 } };
  const legs = [
    { label: "viewer", route: "engine", cells: [{ ...common, routeProof: { sequences }, engineStats: { motif: { ...costs, seekMs } } }] },
    { label: "pixi", route: "sw", cells: [{ ...common, routeProof: { reads: 3 }, shownFrames: 47,
      motifReader: reader, motifs: [{ maxHeldMs: 11 }] }] },
  ];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "report.json" ? JSON.stringify({ legs }) : read(file, ...args));
  const table = await runCli(t, ["--report", "report.json"], 0);
  assert.ok(table.includes(`1× sparse 1920x1080 30fps half · ${motifFrames} frames · 77 bytes on disk · picture lead/behind 4/0`));
  assert.match(table, /1 uploads · 1 reads · µs p50\/p99\/max request→resident 10\/10\/10 wait 1\/1\/1 read\+decode 2\/2\/2 upload 3\/3\/3/);
  assert.match(table, /margin p1\/p50 -1\/-1 · 1 late · 1200 quoted bytes · 2 resident peak/);
  assert.match(table, /median\/max cold 10.00\/20.00 resident 1.00\/2.00/);
  assert.match(table, /Pixi reader 3 reads including warm-up \/ 47 pictures shown in window/);
  assert.match(table, /compare per-frame reader stage times only.*frame cache reuse prevents comparing verdicts and read counts/);
  assert.match(table, /Pixi reader .*"scaleDiv":2.*"decodeMs":4.*"maxHeldMs":11/);
});

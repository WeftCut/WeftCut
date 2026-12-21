import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import { PNG } from "pngjs";

import {
  barrierCosts, capturePreview, cellValidity, checkRoute, cpuPoll, measureScreen, measureVisibleFrames, reportExitCode,
  startVisibleFrameSampler, windowError, routeUnsettled,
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

test("a layer promoted back after a budget refusal is on route, another failure is not", () => {
  const refused = { ...clip, hwFallbackCount: 1, hwDiagnostic: { kind: "failed", reason: "open: hw-budget-exceeded" } };
  const promoted = checkRoute([clip, { ...refused, layerId: "b" }], hw);
  assert.deepEqual([promoted.routeDrift, promoted.admissionSpills, promoted.unavailable], [[], [], false]);
  const lost = { ...refused, layerId: "b", hwDiagnostic: { kind: "failed", reason: "device lost" } };
  assert.match(cellValidity(checkRoute([clip, lost], hw).routeDrift).error, /b: .*device lost/);
});

test("the route is judged only after swaps end and every hardware reader holds a session", () => {
  const two = [clip, { ...clip, layerId: "b" }];
  assert.equal(routeUnsettled(two, 2, hw), null);
  assert.match(routeUnsettled(two, 1, hw), /2 layers read native-gpu.*holds 1/);
  assert.match(routeUnsettled([clip, { ...clip, layerId: "b", swapTargetKey: "ffmpeg:original:new" }], 2, hw), /b is still swapping/);
  const spill = { ...clip, layerId: "b", sourceKind: "sw" };
  assert.equal(routeUnsettled([clip, spill], 1, hw), null);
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

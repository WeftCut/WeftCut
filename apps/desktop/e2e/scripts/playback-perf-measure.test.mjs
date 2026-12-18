import test from "node:test";
import assert from "node:assert/strict";

import { measureVisibleFrames } from "./playback-perf-measure.mjs";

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

test("a picture ahead of the playhead counts as shown", () => {
  const result = measure([sample(0, 0, 33_333), sample(34, 1, 33_333)]);
  assert.equal(result.frames[0].kind, "shown");
  assert.equal(result.frames[0].latenessMs, 0);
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

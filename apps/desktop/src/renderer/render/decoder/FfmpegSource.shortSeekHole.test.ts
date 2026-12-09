// Paused, a short forward seek and then steps back: the frame shown for a time
// must be the frame covering it, not a pre-seek frame that stays. Driven
// through a real FfmpegSource and FrameRing with a fake native lane.
import { describe, expect, it, vi } from "vitest";

// The lane trail reaches the LogBus through `../../ipc`'s `window.api` bridge,
// absent in the node env.
vi.mock("../../ipc", () => ({ logEmit: async () => {} }));
// Keeps the production WebGPU adapter's renderer-fence machinery unloaded.
vi.mock("./transports/GpuTransport", () => ({ GpuTransport: class {} }));

import { FfmpegSource } from "./FfmpegSource";
import { resolveSourceColor } from "./ffprobeColorSpace";
import type { DecodeTransport } from "./transports/DecodeTransport";

const FRAME_US = 33_333;
/// Twin of the native preview lane's horizon (`preview_sw/session.rs`).
const HORIZON_US = 500_000;

const bitmap = () => ({ width: 16, height: 16, close() {} }) as ImageBitmap;

describe("FfmpegSource — paused short forward seek, then steps back", () => {
  /// A native preview lane serving requests as `preview_sw/session.rs`
  /// `serve_request` does: a target ahead of the last one walks on from the
  /// frontier and PASSES every frame that ends by the target (`ends_by`), so
  /// delivery starts at the frame covering the target; a target behind the
  /// last one seeks and redelivers from its covering frame. Either way the
  /// lane ships through `target + HORIZON_US`.
  function nativeLane(src: FfmpegSource): DecodeTransport {
    let frontier = -1;
    let lastTargetUs: number | null = null;
    return {
      open: vi.fn(async () => {}),
      requestFrameAt: vi.fn((tUs: number) => {
        const covering = Math.floor(tUs / FRAME_US);
        const forward = lastTargetUs !== null && tUs >= lastTargetUs;
        const from = forward ? Math.max(frontier + 1, covering) : covering;
        for (let f = from; f * FRAME_US <= tUs + HORIZON_US; f++) {
          src.ring.push(bitmap(), f * FRAME_US, FRAME_US);
          frontier = f;
        }
        lastTargetUs = tUs;
      }),
      onFrame() {}, onError() {}, onEof() {}, onStreamEnd() {},
      dispose: vi.fn(),
    } as unknown as DecodeTransport;
  }

  /// One paused composite as the Compositor runs it: `setAnchorTime` reaches
  /// `CompositionNode.anchor`, which requests the frame for `tUs`, then
  /// `updateClip` selects what the ring holds for it.
  async function composite(src: FfmpegSource, tUs: number) {
    await src.requestFrameAt(tUs);
    return src.ring.selectFrame(tUs);
  }

  /// A software-lane source whose every open gets a fresh native lane.
  function makeSource() {
    const lanes: DecodeTransport[] = [];
    const src: FfmpegSource = new FfmpegSource(
      {
        layerId: "step", mediaId: "m", sourcePath: "/home/u/clip.mp4",
        sourceColor: resolveSourceColor({ width: 1920, height: 1080 }),
        componentAvailable: true, forceLane: "software",
      },
      { makeSw: () => { const lane = nativeLane(src); lanes.push(lane); return lane; } },
    );
    return { src, lanes };
  }

  async function stepBack(src: FfmpegSource, stepUs: number) {
    // Paused: the compositor keeps compositing the same time. Several ticks
    // show whether a wrong picture is a moment's wait or where it stays.
    let selected = null;
    for (let tick = 0; tick < 10; tick++) selected = await composite(src, stepUs);
    return selected;
  }

  function expectCovering(selected: Awaited<ReturnType<typeof composite>>, stepUs: number) {
    expect(selected, "the paused composite holds no frame").not.toBeNull();
    expect(
      { ptsUs: selected!.ptsUs, covers: selected!.ptsUs <= stepUs && stepUs < selected!.ptsUs + selected!.durationUs },
      `frame shown for ${stepUs} us`,
    ).toEqual({ ptsUs: Math.floor(stepUs / FRAME_US) * FRAME_US, covers: true });
  }

  async function seekThenStepBack(seekUs: number, steps: number) {
    const { src } = makeSource();
    const startUs = 30 * FRAME_US; // paused at 1.0 s
    await composite(src, startUs);
    const targetUs = startUs + seekUs;
    await composite(src, targetUs);
    const stepUs = targetUs - steps * FRAME_US;
    return { src, stepUs, selected: await stepBack(src, stepUs) };
  }

  // The lane passes the frames between its frontier and a forward target, so
  // after a short forward seek the ring holds pre-seek frames, a hole, then
  // the target's frames. Stepping back into the hole must request it rather
  // than serve the last pre-seek frame for it.
  it.each([
    { seekUs: 800_000, steps: 3 },
    { seekUs: 600_000, steps: 1 },
  ])("shows the frame covering the time after a $seekUs us forward seek and $steps frame(s) back", async ({ seekUs, steps }) => {
    const { src, stepUs, selected } = await seekThenStepBack(seekUs, steps);
    try {
      expectCovering(selected, stepUs);
    } finally { src.dispose(); }
  });

  it("shows the frame covering the stepped-back time when a lane re-opened during the seek answered it", async () => {
    const { src, lanes } = makeSource();
    try {
      const startUs = 30 * FRAME_US;
      await composite(src, startUs);
      src.setPlaybackScaleDiv(2); // re-opens the software lane
      const targetUs = startUs + 800_000;
      // Lands while the switch runs; the new lane's open requests it.
      await composite(src, targetUs);
      await vi.waitFor(() => expect(lanes[1]?.requestFrameAt).toHaveBeenCalledWith(targetUs));
      const stepUs = targetUs - 3 * FRAME_US;
      expectCovering(await stepBack(src, stepUs), stepUs);
    } finally { src.dispose(); }
  });

  it("a forward seek past lookbehind + horizon leaves no pre-seek frame, so stepping back shows the covering frame", async () => {
    // No pre-seek frame survives the anchor move, so no hole forms in the
    // ring: the stepped-back time reads as uncovered and the lane is asked.
    const { src, stepUs, selected } = await seekThenStepBack(1_200_000, 3);
    try {
      expect(selected?.ptsUs).toBe(Math.floor(stepUs / FRAME_US) * FRAME_US);
    } finally { src.dispose(); }
  });
});

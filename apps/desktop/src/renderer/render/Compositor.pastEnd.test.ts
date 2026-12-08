// A picture clip placed at the length of its longest stream runs past its last
// video frame. There the frame for the playhead is that last frame, however the
// playhead got there (docs/preview.md § Decode). Driven through a real
// Compositor with real FrameRings; the pool hands out fake sessions whose rings
// the test fills the way a decode lane would, reporting the stream's end as
// `FfmpegSource` passes it on.
import { Container, Texture, type Application } from "pixi.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LayerSummary, MediaSummary, ProjectSummary, TrackSummary } from "../ipc";
import { Compositor } from "./Compositor";
import type { ActiveClipProbe } from "./CompositionNode";
import type { ClockSyncSnapshot } from "./clock";
import type { DecodeSession, DecoderPool } from "./decoder/session";
import { FrameRing } from "./decoder/FrameRing";
import { installTimedPresent } from "./previewPresentation";
import { resolveSourceColor } from "./decoder/ffprobeColorSpace";
import { VideoClipSprite } from "./sprite/VideoClipSprite";
import { summaryFixture } from "../testing/summaryFixture";

const FRAME_US = 33_333;
/// PTS of source frame `i` on a 30 fps grid, as a decoder stamps it.
const pts = (i: number): number => Math.round((i * 1_000_000) / 30);
/// 10 s of video, frames 0…299, under a 14 s clip.
const LAST = 299;
const CLIP_US = 14_000_000;

function video(id: string, endUs: number): LayerSummary {
  return {
    id, label: id, t_start_us: 0, t_end_us: endUs, kind: "VideoClip", color_hint: "#000000",
    enabled: true, locked: false,
    params: {
      kind: "VideoClip", media_id: `media-${id}`, media_label: id, src_in_us: 0, src_out_us: endUs,
      speed: 1, opacity: { mode: "Static", value: 1 }, x: { mode: "Static", value: 0 }, y: { mode: "Static", value: 0 },
      scale_x: { mode: "Static", value: 1 }, scale_y: { mode: "Static", value: 1 }, scale_linked: true,
      rotation_deg: { mode: "Static", value: 0 }, anchor_x: { mode: "Static", value: 0.5 }, anchor_y: { mode: "Static", value: 0.5 },
      flip_h: false, flip_v: false, fade_in_us: 0, fade_out_us: 0,
    },
    effects: [],
  };
}

function summary(layers: LayerSummary[]): ProjectSummary {
  const track: TrackSummary = {
    id: "track", kind: "Video", label: "V1", enabled: true, locked: false, muted: false, solo: false,
    role: "a-roll", transient: false, layers,
  };
  return summaryFixture({
    project_id: "project", name: "Past the end", media: [],
    history: { cursor: 0, len: 0, can_undo: false, can_redo: false }, audio_roles: [],
    root: {
      width: 1920, height: 1080, fps_num: 30, fps_den: 1, duration_pinned: false, fps_locked: false,
      duration_us: CLIP_US, tracks: [track], markers: [], links: [],
    },
  });
}

describe("Compositor past a source's last frame", () => {
  let upload: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    upload = vi.spyOn(VideoClipSprite.prototype, "updateFrame").mockImplementation(function (this: VideoClipSprite) {
      this.bindExternalTexture(Texture.WHITE);
    });
  });
  afterEach(() => upload.mockRestore());

  function rig(media?: MediaSummary) {
    const sessions: Array<DecodeSession & { ring: FrameRing }> = [];
    const pool: DecoderPool = {
      acquire(init) {
        const ring = new FrameRing();
        const s = {
          mediaId: init.mediaId, ring, disposed: false,
          ensureReady: async () => {},
          requestFrameAt: async (t: number) => { ring.setAnchor(t); },
          onFirstFrame() {},
          dispose() { ring.dispose(); },
        };
        sessions.push(s);
        return s;
      },
      release() {},
      dispose() { for (const s of sessions) s.dispose(); },
    };
    // The present the preview's ticker runs, captured so a test can submit a
    // composite the way a displayed frame does.
    let present: (() => void) | null = null;
    const app = {
      stage: new Container(), render() {},
      ticker: { add: (fn: () => void) => { present = fn; }, remove() {} },
    } as unknown as Application;
    const compositor = new Compositor({
      app,
      width: 1920, height: 1080, mode: "preview", pool,
      resolveSource: () => ({ engine: "ffmpeg", source: "original", status: "ok", target: "/home/u/clip.mp4", key: "ffmpeg:original:/home/u/clip.mp4" }),
      originalAssetUrl: () => null,
      sourceColor: () => resolveSourceColor({ width: 1920, height: 1080 }), mediaById: () => media,
    });
    installTimedPresent(app);
    vi.spyOn(compositor, "scheduleRepaint").mockImplementation(() => {});
    compositor.setProject(summary([video("clip", CLIP_US)]));
    const push = (i: number) =>
      sessions[0]!.ring.push({ width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap, pts(i), FRAME_US);
    /// The session reports the end of the stream after frame `i`, as
    /// `FfmpegSource` passes it on.
    const endOfStream = (i: number) => sessions[0]!.ring.markStreamEnd(pts(i));
    const probe = (): ActiveClipProbe | null => compositor.activeClipProbe("clip");
    /// A paused step or a settled seek: anchor, then composite.
    const at = (tUs: number): ActiveClipProbe | null => {
      compositor.setAnchorTime(tUs);
      compositor.compositeFrame(tUs);
      return probe();
    };
    /// A seek as `PlaybackEngine` runs it: composite at once, anchor after
    /// the scrub coalescer settles.
    const seekComposite = (tUs: number): ActiveClipProbe | null => {
      compositor.setScrubbing(true);
      compositor.compositeFrame(tUs);
      compositor.setScrubbing(false);
      return probe();
    };
    const submit = () => present?.();
    const dropFrames = () => sessions[0]!.ring.flush();
    return { compositor, push, at, seekComposite, endOfStream, submit, dropFrames };
  }

  it("after a cold seek past the end, holds the pre-seek picture until the session answers, then shows the last frame", () => {
    const { compositor, push, at, seekComposite, endOfStream } = rig();
    try {
      at(pts(60));
      for (let i = 60; i <= 75; i++) push(i); // the ring 2.0 … 2.5 s, as before the seek
      expect(at(pts(60))?.boundFramePtsUs).toBe(pts(60));

      const target = 12_000_000;
      // Frame 75 is the ring's newest, but it is neither the frame for 12 s
      // nor the stream's last: binding it would leave a picture from
      // neither position on screen.
      expect(seekComposite(target)?.boundFramePtsUs).toBe(pts(60));
      expect(at(target)?.boundFramePtsUs).toBe(pts(60));

      // The session's answer: the last frame, then the end.
      push(LAST);
      endOfStream(LAST);
      expect(at(target)?.boundFramePtsUs).toBe(pts(LAST));
    } finally {
      compositor.dispose();
    }
  });

  it("keeps the last frame for a seek from just before the end into the tail, with no new answer", () => {
    // Paused in the picture's last half second, the ring already holds the
    // last frame and the session has reported the end. A seek more than the
    // lookbehind past the end then gets nothing new from the session (its
    // drained cursor absorbs a short jump): the frame it already sent is the
    // answer.
    const { compositor, push, at, seekComposite, endOfStream } = rig();
    try {
      at(pts(294));
      for (let i = 294; i <= LAST; i++) push(i);
      endOfStream(LAST);
      expect(at(pts(294))?.boundFramePtsUs).toBe(pts(294));
      const target = 10_700_000;
      expect(seekComposite(target)?.boundFramePtsUs).toBe(pts(LAST));
      expect(at(target)?.boundFramePtsUs).toBe(pts(LAST));
    } finally {
      compositor.dispose();
    }
  });

  /// The file as import probes it: its length is the audio's, 14 s.
  const fourteenSecondFile = { id: "media-clip", kind: "Video", duration_us: CLIP_US } as MediaSummary;

  /// Plays comp frames `from` … `to` (inclusive) the way the playback loop
  /// drives the compositor, and returns the session's dropped-frame count.
  function playThrough(r: ReturnType<typeof rig>, from: number, to: number): number {
    r.compositor.setMasterPlayState(true);
    for (let f = from; f <= to; f++) {
      const tUs = pts(f);
      r.compositor.setAnchorTime(tUs);
      r.compositor.compositeFrame(tUs);
    }
    return r.compositor.getPerfSnapshot().underrun.droppedFrames;
  }

  it("playing on past the last frame while the audio runs drops no frames", () => {
    const r = rig(fourteenSecondFile);
    try {
      r.at(pts(290)); // paused inside the picture
      for (let i = 280; i <= LAST; i++) r.push(i);
      r.endOfStream(LAST);
      // From inside the picture to the end of the clip.
      expect(playThrough(r, 290, 419)).toBe(0);
    } finally {
      r.compositor.dispose();
    }
  });

  it("a held frame the session has not reported as the stream's last still counts as dropped", () => {
    const r = rig(fourteenSecondFile);
    try {
      r.at(pts(290)); // paused inside the picture
      for (let i = 280; i <= LAST; i++) r.push(i);
      expect(playThrough(r, 290, 419)).toBeGreaterThan(0);
    } finally {
      r.compositor.dispose();
    }
  });

  /// Plays comp frames `from` … `to` with the audio output exactly at the
  /// composited time, submitting each composite, and returns every tick whose
  /// "video late" reading is above zero.
  function lateWhilePlayingInSync(r: ReturnType<typeof rig>, from: number, to: number) {
    let outputUs = 0;
    r.compositor.setOutputClock((): ClockSyncSnapshot => ({
      source: "output-timestamp", timestampAgeMs: 0,
      outputCompUs: outputUs, renderCompUs: outputUs, presentationUs: outputUs,
    }));
    r.compositor.setMasterPlayState(true);
    const lateTicks: Array<{ frame: number; ms: number }> = [];
    for (let f = from; f <= to; f++) {
      outputUs = pts(f);
      r.compositor.setAnchorTime(outputUs);
      r.compositor.compositeFrame(outputUs);
      r.submit();
      const ms = r.compositor.getPerfSnapshot().sync?.videoLateMs ?? null;
      if (ms !== null && ms > 0) lateTicks.push({ frame: f, ms });
    }
    return lateTicks;
  }

  // The file outlasts its last frame, so only the stream's end, not the
  // media's duration, says that frame has no expiry. Sampled as expiring one
  // frame after its PTS, the "video late" reading would grow with the playhead
  // though picture and audio are where they should be.
  it("in-sync playback past the last frame while the audio runs never reads as late video", () => {
    const r = rig(fourteenSecondFile);
    try {
      r.at(pts(290));
      for (let i = 280; i <= LAST; i++) r.push(i);
      r.endOfStream(LAST);
      expect(lateWhilePlayingInSync(r, 290, 419)).toEqual([]);
    } finally {
      r.compositor.dispose();
    }
  });

  it("in-sync playback onto the last frame of a file no longer than its video never reads as late video", () => {
    const r = rig({ id: "media-clip", kind: "Video", duration_us: pts(LAST + 1) } as MediaSummary);
    try {
      r.at(pts(290));
      for (let i = 280; i <= LAST; i++) r.push(i);
      r.endOfStream(LAST);
      expect(lateWhilePlayingInSync(r, 290, 419)).toEqual([]);
    } finally {
      r.compositor.dispose();
    }
  });

  it("in-sync playback on a held last frame the ring no longer serves never reads as late video", () => {
    const r = rig(fourteenSecondFile);
    try {
      r.at(pts(290));
      for (let i = 280; i <= LAST; i++) r.push(i);
      r.endOfStream(LAST);
      expect(lateWhilePlayingInSync(r, 290, 350)).toEqual([]);
      // The sprite keeps the last frame's pixels while the ring is empty.
      r.dropFrames();
      expect(lateWhilePlayingInSync(r, 351, 419)).toEqual([]);
    } finally {
      r.compositor.dispose();
    }
  });

  it("shows the last frame on a clip first composited past the end once the session delivers it", () => {
    const { compositor, push, at, endOfStream } = rig();
    try {
      const target = 12_000_000;
      expect(at(target)?.boundFramePtsUs ?? null).toBeNull();
      push(LAST);
      endOfStream(LAST);
      expect(at(target)?.boundFramePtsUs).toBe(pts(LAST));
    } finally {
      compositor.dispose();
    }
  });
});

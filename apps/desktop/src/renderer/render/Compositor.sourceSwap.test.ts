// The no-flash source swap (`CompositionNode.beginSwap` / `pollSwap`): a
// clip whose resolver identity changes keeps showing its outgoing source until
// the incoming one holds the frame for the playhead. Driven through a real
// Compositor with real FrameRings; the pool hands out fake sessions whose
// rings the test fills the way a decode lane would.
import { Container, Texture, type Application } from "pixi.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LayerSummary, ProjectSummary, TrackSummary } from "../ipc";
import { Compositor } from "./Compositor";
import type { ActiveClipProbe, ResolvedRendererSource } from "./CompositionNode";
import type { DecodeSession, DecoderPool, SourceHandleInit } from "./decoder/session";
import { FrameRing } from "./decoder/FrameRing";
import { resolveSourceColor } from "./decoder/ffprobeColorSpace";
import { VideoClipSprite } from "./sprite/VideoClipSprite";
import { summaryFixture } from "../testing/summaryFixture";

const FRAME_US = 33_333;
/// PTS of source frame `i` on a 30 fps grid, as a decoder stamps it.
const pts = (i: number): number => Math.round((i * 1_000_000) / 30);

const OUTSIDE = "/home/u/footage/clip.mov";
const COPIED = "/home/u/project/Media/clip.mov";
const keyOf = (path: string): string => `ffmpeg:original:${path}`;

function video(id: string, startUs: number, endUs: number): LayerSummary {
  return {
    id, label: id, t_start_us: startUs, t_end_us: endUs, kind: "VideoClip", color_hint: "#000000",
    enabled: true, locked: false,
    params: {
      kind: "VideoClip", media_id: `media-${id}`, media_label: id, src_in_us: 0, src_out_us: endUs - startUs,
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
    project_id: "project", name: "Source swap", media: [],
    history: { cursor: 0, len: 0, can_undo: false, can_redo: false }, audio_roles: [],
    root: {
      width: 1920, height: 1080, fps_num: 30, fps_den: 1, duration_pinned: false, fps_locked: false,
      duration_us: 10_000_000, tracks: [track], markers: [], links: [],
    },
  });
}

type Session = DecodeSession & {
  ring: FrameRing; disposed: boolean; init: SourceHandleInit; requests: number[]; firstFrame: (() => void) | null;
};

/// Whether the frame the clip shows has a presentation interval containing `tUs`.
function covers(probe: ActiveClipProbe | null, tUs: number): boolean {
  const p = probe?.boundFramePtsUs ?? null;
  const d = probe?.boundFrameDurationUs ?? null;
  return p !== null && d !== null && p <= tUs && tUs < p + Math.max(1, d);
}

describe("Compositor no-flash source swap", () => {
  let upload: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // Fake timers so the swap's own poll and deadline fire only when a test
    // advances them: every completion below is driven by a decoded frame or a
    // composite.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    upload = vi.spyOn(VideoClipSprite.prototype, "updateFrame").mockImplementation(function (this: VideoClipSprite) {
      this.bindExternalTexture(Texture.WHITE);
    });
  });
  afterEach(() => {
    upload.mockRestore();
    vi.useRealTimers();
  });

  /// One 2 s clip on a fresh compositor. The import references the outside
  /// file first; `copyLands` moves it to the project's Media/ copy, which
  /// changes the resolver identity and so begins a swap.
  function rig() {
    const sessions = new Map<string, Session>();
    const acquired: Session[] = [];
    let priority: readonly string[] = [];
    const pool: DecoderPool = {
      setPriorityKeys(keys) { priority = keys; return false; },
      acquire(init) {
        const existing = sessions.get(init.layerId);
        if (existing) return existing;
        const ring = new FrameRing();
        const s: Session = {
          init, mediaId: init.mediaId, ring, disposed: false, requests: [], firstFrame: null,
          ensureReady: async () => {},
          requestFrameAt: async (t: number) => { s.requests.push(t); ring.setAnchor(t); },
          onFirstFrame(cb) { s.firstFrame = cb; },
          dispose() { s.disposed = true; ring.dispose(); },
        };
        sessions.set(init.layerId, s);
        acquired.push(s);
        return s;
      },
      release(key) { sessions.get(key)?.dispose(); sessions.delete(key); },
      dispose() { for (const s of sessions.values()) s.dispose(); sessions.clear(); },
    };
    let rs: ResolvedRendererSource = { engine: "ffmpeg", source: "original", status: "ok", target: OUTSIDE, key: keyOf(OUTSIDE) };
    const compositor = new Compositor({
      app: { stage: new Container() } as unknown as Application,
      width: 1920, height: 1080, mode: "preview", pool,
      resolveSource: () => rs, originalAssetUrl: () => null,
      sourceColor: () => resolveSourceColor({ width: 1920, height: 1080 }), mediaById: () => undefined,
    });
    vi.spyOn(compositor, "scheduleRepaint").mockImplementation(() => {});
    const push = (s: Session, ptsUs: number) =>
      s.ring.push({ width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap, ptsUs, FRAME_US);
    /// A seek or a step of the paused playhead: anchor, then composite.
    const at = (tUs: number): ActiveClipProbe | null => {
      compositor.setAnchorTime(tUs);
      compositor.compositeFrame(tUs);
      return compositor.activeClipProbe("clip");
    };
    /// Place the clip at `tUs` with its outgoing source holding frames `from..to`.
    const place = (tUs: number, from: number, to: number): Session => {
      compositor.setProject(summary([video("clip", 0, 2_000_000)]));
      at(tUs);
      const outgoing = acquired[0]!;
      for (let i = from; i <= to; i++) push(outgoing, pts(i));
      expect(covers(at(tUs), tUs)).toBe(true);
      return outgoing;
    };
    const moveToCopy = () => {
      rs = { engine: "ffmpeg", source: "original", status: "ok", target: COPIED, key: keyOf(COPIED) };
    };
    /// The copy into Media/ lands; the next tick begins the swap.
    const copyLands = (tUs: number): Session => {
      moveToCopy();
      const probe = at(tUs);
      expect(probe?.swapTargetKey).toBe(keyOf(COPIED));
      const incoming = acquired.at(-1)!;
      expect(incoming.init.sourcePath).toBe(COPIED);
      return incoming;
    };
    return { compositor, acquired, push, at, place, moveToCopy, copyLands, priority: () => priority };
  }

  it("keeps the incoming swap slot in the priority plan during overlap and after the original is released", () => {
    const { compositor, place, copyLands, push, at, priority } = rig();
    try {
      const outgoing = place(0, 0, 1);
      const incoming = copyLands(0);
      expect(priority()).toContain(outgoing.init.layerId);
      expect(priority()).toContain(incoming.init.layerId);
      expect(outgoing.disposed).toBe(false);
      push(incoming, 0);
      incoming.firstFrame?.();
      expect(outgoing.disposed).toBe(true);
      expect(incoming.disposed).toBe(false);
      at(pts(1));
      expect(priority()).toContain(incoming.init.layerId);
    } finally {
      compositor.dispose();
    }
  });

  it("keeps the outgoing frame through a seek until the incoming source holds the frame covering the playhead", () => {
    const { compositor, push, at, place, copyLands } = rig();
    try {
      place(0, 0, 15);
      const incoming = copyLands(0);
      const target = pts(15);
      const p1 = at(target);
      expect(covers(p1, target)).toBe(true);

      // The incoming source answers its first request, made at the old
      // playhead: frames from the clip's start, none covering the target.
      push(incoming, pts(0));
      push(incoming, pts(1));
      incoming.firstFrame?.();
      const held = at(target);
      expect(held?.swapTargetKey, "the swap completed on frames before the playhead").toBe(keyOf(COPIED));
      expect(covers(held, target), `bound ${held?.boundFramePtsUs} for target ${target}`).toBe(true);
      expect(held?.boundFrameSourceKey).toBe(keyOf(OUTSIDE));

      // Its decode reaches the playhead: the swap completes onto that frame.
      push(incoming, target);
      const done = at(target);
      expect(done?.swapTargetKey).toBeNull();
      expect(done?.builtFromKey).toBe(keyOf(COPIED));
      expect(done?.boundFrameSourceKey).toBe(keyOf(COPIED));
      expect(covers(done, target)).toBe(true);
    } finally {
      compositor.dispose();
    }
  });

  it("does not complete on a later frame when the playhead steps back before the incoming frames", () => {
    const { compositor, push, at, place, copyLands } = rig();
    try {
      place(pts(15), 1, 20);
      const incoming = copyLands(pts(15));
      const back = pts(14);
      expect(covers(at(back), back)).toBe(true);

      // The answer to the request at the old playhead: it starts one frame
      // after where the playhead now is.
      push(incoming, pts(15));
      push(incoming, pts(16));
      incoming.firstFrame?.();
      const held = at(back);
      expect(held?.swapTargetKey, "the swap completed on a frame after the playhead").toBe(keyOf(COPIED));
      expect(covers(held, back), `bound ${held?.boundFramePtsUs} for target ${back}`).toBe(true);
    } finally {
      compositor.dispose();
    }
  });

  it("asks the incoming source for the playhead when the swap begins and on every composite after", () => {
    const { compositor, acquired, at, place, moveToCopy } = rig();
    try {
      place(0, 0, 15);
      // A repaint alone (no anchor tick) re-resolves the clip and begins the
      // swap; no timer has run.
      moveToCopy();
      compositor.compositeFrame(0);
      const incoming = acquired.at(-1)!;
      expect(incoming.init.sourcePath).toBe(COPIED);
      expect(incoming.requests).toEqual([0]);
      at(pts(15));
      expect(incoming.requests.at(-1)).toBe(pts(15));
    } finally {
      compositor.dispose();
    }
  });

  it("completes on the last frame when the playhead sits past the end of the source", () => {
    const { compositor, acquired, push, at, place, copyLands } = rig();
    try {
      // A 1 s source under a 2 s clip: frames 0..29, the last ending at 1 s.
      const last = pts(29);
      place(pts(27), 15, 29);
      const incoming = copyLands(pts(27));

      // The playhead moves past the end; the outgoing source shows its last
      // frame there, and nothing later exists.
      const beyond = 1_200_000;
      const outgoingShows = at(beyond);
      expect(outgoingShows?.boundFramePtsUs).toBe(last);
      expect(outgoingShows?.swapTargetKey).toBe(keyOf(COPIED));

      // The incoming source decodes through to the end of the stream.
      for (let i = 27; i <= 29; i++) push(incoming, pts(i));
      incoming.firstFrame?.();
      const done = at(beyond);
      expect(done?.swapTargetKey, "the swap never completed past the end of the source").toBeNull();
      expect(done?.builtFromKey).toBe(keyOf(COPIED));
      expect(done?.boundFrameSourceKey).toBe(keyOf(COPIED));
      expect(done?.boundFramePtsUs).toBe(last);

      // Completed for good: no later swap is begun while the playhead stays.
      const handles = acquired.length;
      vi.advanceTimersByTime(60_000);
      const later = at(beyond);
      expect(later?.swapTargetKey).toBeNull();
      expect(acquired).toHaveLength(handles);
    } finally {
      compositor.dispose();
    }
  });

  it("completes when parked past the end of the source, once the incoming source answers with the last frame", () => {
    // Begun with the playhead parked more than the lookbehind past the last
    // frame: neither source ever walked there. Each lane answers the target
    // with the stream's last frame, then reports the end.
    const { compositor, acquired, push, at, copyLands } = rig();
    try {
      // A 1 s source (frames 0..29) under the 2 s clip.
      const last = pts(29);
      const parked = 1_700_000;
      compositor.setProject(summary([video("clip", 0, 2_000_000)]));
      at(parked);
      const outgoing = acquired[0]!;
      push(outgoing, last);
      outgoing.ring.markStreamEnd(last);
      expect(at(parked)?.boundFramePtsUs).toBe(last);

      const incoming = copyLands(parked);
      push(incoming, last);
      incoming.ring.markStreamEnd(last);
      incoming.firstFrame?.();
      const done = at(parked);
      expect(done?.swapTargetKey, "the swap never completed past the end of the source").toBeNull();
      expect(done?.boundFrameSourceKey).toBe(keyOf(COPIED));
      expect(done?.boundFramePtsUs).toBe(last);

      const handles = acquired.length;
      vi.advanceTimersByTime(60_000);
      expect(at(parked)?.swapTargetKey).toBeNull();
      expect(acquired).toHaveLength(handles);
    } finally {
      compositor.dispose();
    }
  });

  it("does not complete on a frame both rings kept from before a forward seek", () => {
    // Both sources decoded the same region before the seek, and each ring
    // keeps its newest frame past the window. That frame is not the frame for
    // the new playhead, so it must neither be shown for it nor let the swap
    // complete.
    const { compositor, push, at, place, copyLands } = rig();
    try {
      const outgoing = place(pts(15), 0, 15);
      const incoming = copyLands(pts(15));
      const target = 1_500_000;
      // The seek composites at once; the anchor follows the scrub coalescer.
      compositor.setScrubbing(true);
      compositor.compositeFrame(target);
      compositor.setScrubbing(false);
      for (let i = 0; i <= 15; i++) push(incoming, pts(i)); // its answer to the old playhead
      const held = at(target);
      expect(held?.swapTargetKey, "the swap completed on a frame from before the seek").toBe(keyOf(COPIED));
      expect(held?.boundFramePtsUs).toBe(pts(15));
      expect(held?.boundFrameSourceKey).toBe(keyOf(OUTSIDE));

      // The incoming source reaches the new playhead: the swap completes there.
      push(incoming, pts(45));
      push(outgoing, pts(45));
      const done = at(target);
      expect(done?.swapTargetKey).toBeNull();
      expect(covers(done, target)).toBe(true);
    } finally {
      compositor.dispose();
    }
  });

  it("completes at an unmoved playhead once the incoming source holds its frame", () => {
    const { compositor, push, at, place, copyLands } = rig();
    try {
      const target = pts(30);
      place(target, 20, 40);
      const incoming = copyLands(target);
      push(incoming, target);
      incoming.firstFrame?.();
      const done = at(target);
      expect(done?.swapTargetKey).toBeNull();
      expect(done?.boundFrameSourceKey).toBe(keyOf(COPIED));
      expect(covers(done, target)).toBe(true);
    } finally {
      compositor.dispose();
    }
  });

  it("completes at the head of the stream when the incoming first frame starts just after 0", () => {
    const { compositor, push, at, place, copyLands } = rig();
    try {
      place(0, 0, 15);
      const incoming = copyLands(0);
      // A CTS / edit-list offset: the stream's first frame is stamped 10 ms.
      push(incoming, 10_000);
      incoming.firstFrame?.();
      const done = at(0);
      expect(done?.swapTargetKey).toBeNull();
      expect(done?.boundFramePtsUs).toBe(10_000);
    } finally {
      compositor.dispose();
    }
  });
});

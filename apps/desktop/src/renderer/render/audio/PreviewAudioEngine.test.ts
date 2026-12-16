import { afterEach, describe, expect, it, vi } from "vitest";
import { summaryFixture, compositionFixture, groupLayerFixture, ROOT_ID } from "../../testing/summaryFixture";
import type { LayerSummary, TrackSummary } from "../../ipc";
import type { AudioGraph } from "./AudioGraph";
import { PreviewAudioEngine } from "./PreviewAudioEngine";
import { lastFrameAnchorUs } from "../../frames";
import { CHUNK_FRAMES, LOOKAHEAD_S, SAMPLE_RATE } from "./chunkSchedule";

const reads = vi.hoisted(() => ({ gate: null as Promise<void> | null,
  opens: [] as string[], windows: [] as number[], failOpen: false, failRead: false }));
vi.mock("./conformSource", () => ({
  ConformSource: class {
    header = { channels: 1 };
    static async open(url: string) {
      reads.opens.push(url);
      if (reads.failOpen) throw new Error("conform unavailable");
      return new this();
    }
    async readWindow(_start: number, frames: number, signal?: AbortSignal) {
      reads.windows.push(_start);
      if (reads.gate) await reads.gate;
      signal?.throwIfAborted();
      if (reads.failRead) throw new DOMException("PCM fetch failed", "NetworkError");
      return [new Float32Array(frames)];
    }
  },
}));

function node() {
  return {
    gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
    onended: null, buffer: null,
  };
}
function setup(startUs = 0) {
  vi.useFakeTimers();
  const sources: ReturnType<typeof node>[] = [];
  const ctx = {
    currentTime: 10, state: "running", onstatechange: null,
    createGain: node, createChannelSplitter: node, createChannelMerger: node,
    createBuffer: () => ({ copyToChannel: vi.fn() }),
    createBufferSource: () => { const n = node(); sources.push(n); return n; },
  };
  const graph = { ctx, resume: vi.fn(async () => {}), dispose: vi.fn(),
    roleBusInput: node, setMasterMute: vi.fn() } as unknown as AudioGraph;
  const layer: LayerSummary = {
    id: "audio", label: null, kind: "Audio", enabled: true, locked: false,
    color_hint: "#fff", effects: [], t_start_us: startUs, t_end_us: startUs + 5_000_000,
    params: { kind: "Audio", media_id: "media", media_label: "tone.wav",
      src_in_us: 0, src_out_us: 5_000_000, gain_db: { mode: "Static", value: 0 },
      pan: { mode: "Static", value: 0 }, fade_in_us: 0, fade_out_us: 0,
      mute: false, role: "dialogue" },
  };
  const track: TrackSummary = { id: "track", label: "Audio", kind: "Audio",
    enabled: true, locked: false, muted: false, solo: false, role: "audio-a",
    transient: false, layers: [layer] };
  const summary = summaryFixture({ root: { duration_us: 10_000_000, tracks: [track] } });
  const source = { url: "weftcut-media://tone.conform" as string | null };
  const engine = new PreviewAudioEngine(graph, () => source.url);
  engine.setProject(summary, ROOT_ID);
  return { engine, ctx, sources, summary, graph, source, layer, track };
}
async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
/// Press Play and read the preparation deadline it arms: the longest timeout
/// scheduled by the call.
function playReadingDeadline(engine: PreviewAudioEngine): number {
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  try {
    engine.play();
    return Math.max(...timeouts.mock.calls.map(([, ms]) => ms ?? 0));
  } finally { timeouts.mockRestore(); }
}
afterEach(() => { reads.gate = null; reads.opens = []; reads.windows = []; reads.failOpen = false; reads.failRead = false; vi.restoreAllMocks(); vi.useRealTimers(); });

describe("session-owned preview audio transport", () => {
  it("allows seeking while export preparation holds playback and resumes at the new position", async () => {
    const { engine } = setup();
    try {
      engine.play();
      await settle();
      expect(engine.snapshot().phase).toBe("playing");
      const resume = engine.suspendPlayback();
      engine.seek(1_000_000);
      engine.play();
      expect(engine.snapshot().phase).toBe("paused");
      expect(engine.positionUs()).toBe(1_000_000);
      resume();
      await settle();
      expect(engine.snapshot().phase).toBe("playing");
      expect(engine.positionUs()).toBe(1_000_000);
    } finally { engine.dispose(); }
  });

  it("keeps retimed preparation and playback through marker and visual-only edits", async () => {
    const { engine: unused, graph, summary, layer } = setup();
    unused.dispose();
    if (layer.params.kind !== 'Audio') throw new Error('audio fixture');
    layer.params.time_map = { kind: 'Affine', rate: { num: 2, den: 1 } };
    const prepare = vi.fn(async () => [{ role: 'dialogue' as const, url: 'stem.vconf', duration_us: 10_000_000 }]);
    const engine = new PreviewAudioEngine(graph, () => 'source.vconf', prepare);
    try {
      engine.setProject(summary, ROOT_ID); engine.play(); await settle();
      expect(engine.snapshot().phase).toBe('playing');
      const changed = structuredClone(summary);
      changed.compositions[ROOT_ID]!.markers.push({ id: 'marker', label: 'Cue', t_us: 1_000_000,
        end_t_us: null, note: '', color_hint: '#fff', anchor_layer: null, anchor_src_us: null, hibernating: false });
      changed.compositions[ROOT_ID]!.width = 1280;
      changed.compositions[ROOT_ID]!.tracks[0]!.layers[0]!.label = 'renamed';
      engine.setProject(changed, ROOT_ID);
      expect(prepare).toHaveBeenCalledOnce();
      expect(engine.snapshot().phase).toBe('playing');
    } finally { engine.dispose(); }
  });

  it('does not cancel pending retimed preparation on a marker edit', async () => {
    const { engine: unused, graph, summary, layer } = setup(); unused.dispose();
    if (layer.params.kind !== 'Audio') throw new Error('audio fixture');
    layer.params.time_map = { kind: 'Affine', rate: { num: 2, den: 1 } };
    let finish!: (stems: []) => void;
    const prepare = vi.fn((_id: string, _signal: AbortSignal) => new Promise<[]>(resolve => { finish = resolve; }));
    const engine = new PreviewAudioEngine(graph, () => 'source.vconf', prepare);
    try {
      engine.setProject(summary, ROOT_ID); engine.play();
      engine.setProject(structuredClone(summary), ROOT_ID);
      expect(prepare).toHaveBeenCalledOnce();
      expect(prepare.mock.calls[0]![1].aborted).toBe(false);
      finish([]); await settle();
      expect(engine.snapshot().phase).toBe('playing');
    } finally { engine.dispose(); }
  });

  it('reprepares nested audio for Group timing, audio edits, role gates and landed sources, never for a lock', async () => {
    const { engine: unused, graph, track } = setup(); unused.dispose();
    const group = groupLayerFixture({ tEndUs: 5_000_000, srcOutUs: 5_000_000 });
    if (group.params.kind !== 'CompositionRef') throw new Error('group fixture');
    group.params.time_map = { kind: 'Affine', rate: { num: 2, den: 1 } };
    let summary = summaryFixture({ root: { duration_us: 5_000_000, tracks: [{ ...track, layers: [group] }] },
      groups: [compositionFixture({ id: 'comp-group', duration_us: 10_000_000, tracks: [track] })] });
    let source = 'source.vconf';
    const prepare = vi.fn(async () => []);
    const engine = new PreviewAudioEngine(graph, () => source, prepare);
    const update = async (change: () => void) => {
      const count = prepare.mock.calls.length;
      summary = structuredClone(summary); change();
      engine.setProject(summary, ROOT_ID); await settle();
      expect(prepare).toHaveBeenCalledTimes(count + 1);
    };
    const unchanged = async (change: () => void) => {
      const count = prepare.mock.calls.length;
      summary = structuredClone(summary); change();
      engine.setProject(summary, ROOT_ID); await settle();
      expect(prepare, 'this change must not re-prepare retimed audio').toHaveBeenCalledTimes(count);
    };
    const groupParams = () => {
      const p = summary.compositions[ROOT_ID]!.tracks[0]!.layers[0]!.params;
      if (p.kind !== 'CompositionRef') throw new Error('group fixture');
      return p;
    };
    const child = () => summary.compositions['comp-group']!.tracks[0]!.layers[0]!;
    const audio = () => {
      const p = child().params;
      if (p.kind !== 'Audio') throw new Error('audio fixture');
      return p;
    };
    try {
      engine.setProject(summary, ROOT_ID); await settle();
      await update(() => { groupParams().preserve_pitch = false; });
      await update(() => { groupParams().time_map = { kind: 'Affine', rate: { num: 3, den: 2 } }; });
      await update(() => { groupParams().src_in_us = 100_000; });
      await update(() => { groupParams().source_phase = { in: { num: 1, den: 2 }, out: { num: 0, den: 1 } }; });
      await update(() => { audio().gain_db = { mode: 'Static', value: -6 }; });
      await update(() => { audio().pan = { mode: 'Static', value: 0.5 }; });
      await update(() => { audio().fade_in_us = 100_000; });
      await update(() => { audio().src_out_us -= 100_000; });
      await update(() => { summary.compositions['comp-group']!.tracks[0]!.muted = true; });
      await update(() => { summary.compositions['comp-group']!.tracks[0]!.muted = false; });
      await update(() => { audio().role = 'music'; });
      await update(() => { audio().time_map = { kind: 'Affine', rate: { num: 2, den: 1 } }; });
      await update(() => { audio().preserve_pitch = false; });
      // A lock guards edits and never sound (docs/data-model.md#track).
      await unchanged(() => {
        child().locked = true; summary.compositions['comp-group']!.tracks[0]!.locked = true;
        summary.compositions[ROOT_ID]!.tracks[0]!.layers[0]!.locked = true; summary.compositions[ROOT_ID]!.tracks[0]!.locked = true;
      });
      await update(() => { child().effects = [{ id: 'fx', kind: 'test', enabled: true, params: {} }]; });
      await update(() => { summary.compositions['comp-group']!.duration_us += 100_000; });
      await update(() => { summary.audio_roles = [{ role: 'music', gain_db: -3, muted: true, solo: false }]; });
      await update(() => { source = 'baked.vconf'; });
      await update(() => { summary.project_id = 'replacement'; });
      await update(() => { summary.compositions['comp-group']!.tracks[0]!.enabled = false; });
    } finally { engine.dispose(); }
  });

  it("starts and pauses real mixers without a visual ticker; pause stops synchronously", async () => {
    const { engine, sources } = setup();
    engine.play();
    expect(engine.snapshot().phase).toBe("preparing");
    await settle();
    expect(engine.snapshot().phase).toBe("playing");
    expect(sources.length).toBeGreaterThan(0);
    engine.pause();
    expect(sources.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
    expect(engine.snapshot().phase).toBe("paused");
    engine.dispose();
  });

  it("holds the clock until PCM is ready and never resurrects a cancelled play", async () => {
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    const { engine, ctx, sources } = setup();
    engine.play();
    await settle();
    ctx.currentTime += 1;
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.positionUs()).toBe(0);
    engine.pause();
    release();
    await settle();
    expect(sources).toHaveLength(0);
    expect(engine.snapshot().phase).toBe("paused");
    engine.dispose();
  });

  it("pre-schedules an upcoming clip before its boundary", async () => {
    const { engine, ctx, sources } = setup(1_000_000);
    engine.play();
    await settle();
    await vi.advanceTimersByTimeAsync(25);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources[0]!.start.mock.calls[0]![0]).toBeGreaterThan(ctx.currentTime + 0.9);
    engine.dispose();
  });

  it("unrelated project updates neither restart pending reads nor extend the preparation deadline", async () => {
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    const { engine, summary } = setup();
    const deadlineMs = playReadingDeadline(engine); await settle();
    const windows = reads.windows.length;
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    engine.setProject({ ...summary, name: "renamed" }, ROOT_ID); await settle();
    expect(reads.windows).toHaveLength(windows);
    expect(engine.snapshot().phase).toBe("preparing");
    await vi.advanceTimersByTimeAsync(1);
    expect(engine.snapshot().phase).toBe("error");
    release(); await settle();
    engine.dispose();
  });

  it("seek and project replacement invalidate pending reads", async () => {
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    const { engine, sources, summary } = setup();
    engine.play();
    await settle();
    engine.seek(2_000_000);
    engine.setProject({ ...summary, project_id: "replacement" }, ROOT_ID);
    release();
    await settle();
    expect(sources).toHaveLength(0);
    expect(engine.snapshot().phase).toBe("paused");
    expect(engine.positionUs()).toBe(0);
    engine.dispose();
  });

  it("reports resume failures instead of claiming playback", async () => {
    const { engine, graph, sources } = setup();
    vi.mocked(graph.resume).mockRejectedValueOnce(new Error("device unavailable"));
    engine.play();
    await settle();
    expect(engine.snapshot().phase).toBe("error");
    expect(engine.snapshot().error).toContain("device unavailable");
    expect(sources).toHaveLength(0);
    engine.dispose();
  });

  it("retries a failed conform open on the next Play", async () => {
    reads.failOpen = true;
    const { engine } = setup();
    engine.play(); await settle();
    expect(engine.snapshot().phase).toBe("error");
    reads.failOpen = false;
    engine.play(); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    engine.dispose();
  });

  it("keeps preparing while a conform is missing, then starts when it arrives", async () => {
    const { engine, source, summary } = setup();
    source.url = null;
    // Force a new media identity: a transient null for the same source keeps
    // the last known artifact, as it did before the ownership move.
    engine.setProject(null, null);
    engine.setProject(summary, ROOT_ID);
    engine.play(); await settle();
    expect(engine.snapshot().phase).toBe("preparing");
    source.url = "weftcut-media://ready.conform";
    engine.refresh(); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    engine.dispose();
  });

  it("times out preparation, and a late read cannot turn the error into playback", async () => {
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    const { engine, sources } = setup();
    const deadlineMs = playReadingDeadline(engine); await settle();
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(engine.snapshot().phase).toBe("preparing");
    await vi.advanceTimersByTimeAsync(1);
    expect(engine.snapshot().phase).toBe("error");
    release(); await settle();
    expect(sources).toHaveLength(0);
    engine.dispose();
  });

  it("rapid play/pause/play and backward seek leave only the latest schedule audible", async () => {
    const { engine, sources } = setup();
    engine.play(); engine.pause(); engine.play(); await settle();
    const beforeSeek = [...sources];
    engine.seek(2_000_000); await settle();
    const afterFirstSeek = sources.slice(beforeSeek.length);
    expect(afterFirstSeek.length).toBeGreaterThan(0);
    engine.seek(0); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    expect(beforeSeek.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    expect(afterFirstSeek.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    const audible = sources.filter((s) => s.stop.mock.calls.length === 0);
    expect(audible.length).toBeGreaterThan(0);
    // The one layer's lookahead window, starting mid-chunk, overlaps at most
    // one chunk beyond its length.
    expect(audible.length).toBeLessThanOrEqual(Math.ceil((LOOKAHEAD_S * SAMPLE_RATE) / CHUNK_FRAMES) + 1);
    engine.pause();
    expect(sources.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    engine.dispose();
  });

  it("keeps unchanged artifacts, applies parameter edits and swaps a bake exactly once", async () => {
    const { engine, sources, source, summary, layer } = setup();
    engine.play(); await settle();
    engine.setProject({ ...summary, name: "renamed" }, ROOT_ID); await settle();
    expect(reads.opens).toHaveLength(1);
    if (layer.params.kind !== "Audio") throw new Error("fixture");
    layer.params = { ...layer.params, gain_db: { mode: "Static", value: -6 } };
    engine.setProject(summary, ROOT_ID); await settle();
    expect(reads.opens).toHaveLength(1);
    const beforeSwap = [...sources];
    source.url = "weftcut-media://baked.conform";
    engine.refresh(); await settle(); engine.refresh(); await settle();
    expect(reads.opens).toEqual(["weftcut-media://tone.conform", "weftcut-media://baked.conform"]);
    expect(beforeSwap.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    source.url = null;
    engine.refresh(); await settle();
    expect(reads.opens).toHaveLength(2);
    engine.dispose();
  });

  it("applies parent track solo and mute to nested sound without changing the child mix", async () => {
    const { engine, sources, track } = setup();
    const parent = { ...track, id: "parent", layers: [groupLayerFixture()] };
    const other = { ...track, id: "other", layers: [{ ...track.layers[0]!, id: "other-clip" }], solo: true, muted: true };
    const summary = summaryFixture({ root: { tracks: [parent, other] },
      groups: [compositionFixture({ id: "comp-group", tracks: [track] })] });
    const live = () => sources.some(s => !s.stop.mock.calls.length);
    try {
      engine.setProject(summary, ROOT_ID);
      engine.play(); await settle();
      expect(live()).toBe(false);
      parent.solo = true;
      engine.setProject(summary, ROOT_ID); await settle();
      expect(live()).toBe(true);
      parent.muted = true;
      engine.setProject(summary, ROOT_ID); await settle();
      expect(live()).toBe(false);
      expect(track.muted).toBe(false);
      parent.muted = false;
      parent.solo = false;
      other.enabled = false;
      engine.setProject(summary, ROOT_ID); await settle();
      expect(live()).toBe(true);
      other.enabled = true;
      other.layers = [];
      engine.setProject(summary, ROOT_ID); await settle();
      expect(live()).toBe(true);
    } finally { engine.dispose(); }
  });

  it("track/role gating and deleting layers stop scheduled sources on the edit", async () => {
    const { engine, sources, summary, track } = setup();
    // Each edit must find a scheduled, unstopped source to stop.
    const live = () => sources.filter((s) => s.stop.mock.calls.length === 0);
    engine.play(); await settle();
    expect(live()).not.toHaveLength(0);
    track.enabled = false;
    engine.setProject(summary, ROOT_ID);
    expect(live()).toHaveLength(0);
    track.enabled = true;
    engine.setProject(summary, ROOT_ID); await settle();
    expect(live()).not.toHaveLength(0);
    engine.setProject({ ...summary, audio_roles: [{ role: "dialogue", gain_db: 0, muted: true, solo: true }] }, ROOT_ID);
    expect(live()).toHaveLength(0);
    engine.setProject(summary, ROOT_ID); await settle();
    expect(live()).not.toHaveLength(0);
    track.layers = [];
    engine.setProject(summary, ROOT_ID);
    expect(live()).toHaveLength(0);
    engine.dispose();
  });

  it("advances and stops at the material end without any visual frames", async () => {
    const { engine, ctx, sources } = setup();
    const moments: number[] = [];
    engine.onTimeUpdate((us) => moments.push(us));
    engine.play(); await settle();
    ctx.currentTime += 2;
    await vi.advanceTimersByTimeAsync(32);
    expect(engine.positionUs()).toBeGreaterThan(1_900_000);
    ctx.currentTime += 4;
    await vi.advanceTimersByTimeAsync(32);
    expect(engine.snapshot().phase).toBe("paused");
    expect(engine.positionUs()).toBe(4_966_667);
    expect(moments.every((us) => us <= 4_966_667)).toBe(true);
    expect(sources.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    engine.dispose();
  });

  it("a bounded play pauses on the last frame before its stop, and holds that frame meanwhile", async () => {
    const { engine, ctx } = setup();
    const moments: number[] = [];
    engine.onTimeUpdate((us) => moments.push(us));
    const stopUs = 2_000_000;
    const last = lastFrameAnchorUs(stopUs, 30, 1);
    try {
      engine.seek(500_000);
      engine.play(stopUs); await settle();
      expect(engine.isPlaying()).toBe(true);
      ctx.currentTime += 3;
      await vi.advanceTimersByTimeAsync(32);
      expect(engine.snapshot().phase).toBe("paused");
      expect(engine.positionUs()).toBe(last);
      expect(moments.every((us) => us <= last)).toBe(true);
      // The bound went with the stop: the next play runs on to the material end.
      engine.play(); await settle();
      ctx.currentTime += 1;
      await vi.advanceTimersByTimeAsync(32);
      expect(engine.isPlaying()).toBe(true);
      expect(engine.positionUs()).toBeGreaterThan(stopUs);
    } finally { engine.dispose(); }
  });

  it.each(["pause and play", "seek", "play"] as const)("a user's %s drops a bounded play's stop", async (action) => {
    const { engine, ctx } = setup();
    const stopUs = 2_000_000;
    try {
      engine.play(stopUs); await settle();
      if (action === "pause and play") { engine.pause(); engine.play(); }
      else if (action === "seek") engine.seek(1_000_000);
      else engine.play();
      await settle();
      ctx.currentTime += 3;
      await vi.advanceTimersByTimeAsync(32);
      expect(engine.isPlaying()).toBe(true);
      expect(engine.positionUs()).toBeGreaterThan(stopUs);
    } finally { engine.dispose(); }
  });

  it("holds observable time at the last frame while raw time still approaches the end", async () => {
    const { engine, ctx } = setup();
    const moments: number[] = [];
    engine.onTimeUpdate(us => moments.push(us));
    try {
      engine.play(); await settle();
      // The start lead is 10 ms: raw time is 4.985s, which rounds to the
      // exclusive 5s boundary. The audio must still play its remaining tail.
      ctx.currentTime = 14.995;
      await vi.advanceTimersByTimeAsync(16);
      expect(engine.isPlaying()).toBe(true);
      expect(engine.positionUs()).toBe(4_966_667);
      expect(moments.at(-1)).toBe(4_966_667);
      ctx.currentTime = 15.015;
      expect(engine.positionUs()).toBe(4_966_667);
      engine.pause();
      expect(engine.positionUs()).toBe(4_966_667);
      // User-directed paused seeks and edit previews are not playback.
      engine.seek(6_000_000);
      expect(engine.positionUs()).toBe(6_000_000);
      engine.seek(7_000_000, "preview");
      expect(engine.positionUs()).toBe(7_000_000);
    } finally { engine.dispose(); }
  });

  it("schedules two placements of a trimmed Group independently, before either is drawn", async () => {
    const { engine, sources, summary, layer, track, ctx } = setup();
    engine.setProject(null, null);
    reads.opens = []; reads.windows = [];
    const child = compositionFixture({ id: "child", tracks: [{ ...track, layers: [layer] }] });
    const stat = (value: number) => ({ mode: "Static" as const, value });
    const ref = (id: string, start: number): LayerSummary => ({
      ...layer, id, kind: "CompositionRef", t_start_us: start, t_end_us: start + 2_000_000,
      params: { kind: "CompositionRef", composition_id: child.id, composition_label: null,
        src_in_us: 1_000_000, src_out_us: 3_000_000, x: stat(0), y: stat(0),
        scale_x: stat(1), scale_y: stat(1), scale_linked: true, rotation_deg: stat(0),
        opacity: stat(1), anchor_x: stat(0.5), anchor_y: stat(0.5) },
    });
    const root = summary.compositions[ROOT_ID]!;
    const grouped = { ...summary, compositions: { [ROOT_ID]: { ...root,
      tracks: [{ ...track, layers: [ref("first", 0), ref("second", 2_000_000)] }] }, child } };
    engine.setProject(grouped, ROOT_ID);
    engine.play(); await settle();
    expect(reads.opens).toHaveLength(2);
    expect(reads.windows).toContain(SAMPLE_RATE); // clipped source head = one second
    expect(reads.windows).not.toContain(0);
    // Both placements read source 1 s–3 s, one chunk per second: the first at
    // root 0 s and 1 s, the second at root 2 s and 3 s. Each chunk starts where
    // the clock anchor puts its root time; the earliest is root 0.
    const chunkS = CHUNK_FRAMES / SAMPLE_RATE;
    const startsAt = () => sources.map((s) => s.start.mock.calls[0]![0] as number).sort((a, b) => a - b);
    const anchor = startsAt()[0]!;
    const chunksFromRootZero = (count: number) =>
      Array.from({ length: count }, (_, k) => expect.closeTo(anchor + k * chunkS, 9));
    // Only the lookahead is scheduled: the second placement's head, not its tail.
    expect(startsAt()).toEqual(chunksFromRootZero(LOOKAHEAD_S / chunkS));
    ctx.currentTime += chunkS;
    await vi.advanceTimersByTimeAsync(16);
    // The second placement's tail is replenished at root 3 s.
    expect(startsAt()).toEqual(chunksFromRootZero(LOOKAHEAD_S / chunkS + 1));
    engine.dispose();
  });

  it("borrows the monitor for an edit without moving or publishing the Moment", async () => {
    const { engine } = setup();
    const moments: number[] = [];
    engine.onTimeUpdate((us) => moments.push(us));
    engine.seek(500_000);
    engine.seek(2_000_000, "preview");
    expect(engine.positionUs()).toBe(2_000_000);
    expect(moments).toEqual([500_000]);
    engine.play(); await settle();
    expect(engine.positionUs()).toBe(500_000);
    engine.dispose();
  });

  it("surfaces device interruption and permits an explicit resume", async () => {
    const { engine, ctx, sources } = setup();
    engine.play(); await settle();
    ctx.state = "suspended";
    await vi.advanceTimersByTimeAsync(16);
    expect(engine.snapshot().phase).toBe("error");
    expect(sources.every((s) => s.stop.mock.calls.length > 0)).toBe(true);
    ctx.state = "running";
    engine.play(); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    engine.dispose();
  });

  it("keeps playing when a clip leaves the audio window during a pending read", async () => {
    const { engine, ctx, summary, track, layer } = setup();
    track.layers.push({ ...layer, id: "later-silent-clip", t_start_us: 8_000_000, t_end_us: 10_000_000 });
    engine.setProject(summary, ROOT_ID);
    engine.play(); await settle();
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    ctx.currentTime += 1;
    await vi.advanceTimersByTimeAsync(16);
    ctx.currentTime += 5;
    await vi.advanceTimersByTimeAsync(16);
    release(); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    engine.dispose();
  });

  it("keeps playing when delayed PCM reads are evicted after a clock advance", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { engine, ctx, summary, layer, sources } = setup();
    layer.t_end_us = 20_000_000;
    if (layer.params.kind !== "Audio") throw new Error("fixture");
    layer.params.src_out_us = 20_000_000;
    engine.setProject(summary, ROOT_ID);
    engine.play(); await settle();
    let release!: () => void;
    reads.gate = new Promise<void>((r) => { release = r; });
    for (const advance of [1, 4, 4]) {
      ctx.currentTime += advance;
      await vi.advanceTimersByTimeAsync(16);
    }
    release(); await settle();
    await vi.advanceTimersByTimeAsync(16);
    expect(engine.snapshot().phase).toBe("playing");
    expect(sources.some((source) => source.stop.mock.calls.length === 0 &&
      (source.start.mock.calls[0]?.[0] as number) >= ctx.currentTime)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("ignores muted retimed Audio layers and toggles preparation on mute changes", async () => {
    const { engine: unused, graph, summary, layer } = setup();
    unused.dispose();
    if (layer.params.kind !== "Audio") throw new Error("audio fixture");
    layer.params.time_map = { kind: "Affine", rate: { num: 2, den: 1 } };
    layer.params.mute = true;
    const prepare = vi.fn(async () => []);
    const engine = new PreviewAudioEngine(graph, () => "source.vconf", prepare);
    try {
      engine.setProject(summary, ROOT_ID);
      await settle();
      expect(prepare).not.toHaveBeenCalled();

      const unmuted = structuredClone(summary);
      const p = unmuted.compositions[ROOT_ID]!.tracks[0]!.layers[0]!.params;
      if (p.kind !== "Audio") throw new Error("audio fixture");
      p.mute = false;
      engine.setProject(unmuted, ROOT_ID);
      await settle();
      expect(prepare).toHaveBeenCalledOnce();
    } finally {
      engine.dispose();
    }
  });

  it("re-prepares when a heard retimed layer's crossfade into a muted or disabled partner changes", async () => {
    for (const silence of ["muted", "disabled"] as const) {
      const { engine: unused, graph, summary, layer } = setup();
      unused.dispose();
      if (layer.params.kind !== "Audio") throw new Error("audio fixture");
      layer.params.time_map = { kind: "Affine", rate: { num: 2, den: 1 } };
      const partner: LayerSummary = structuredClone(layer);
      partner.id = "partner";
      if (partner.params.kind !== "Audio") throw new Error("audio fixture");
      delete partner.params.time_map;
      if (silence === "muted") partner.params.mute = true; else partner.enabled = false;
      const root = summary.compositions[ROOT_ID]!;
      root.tracks[0]!.layers = [layer, partner];
      // update_transition without extended_us keeps the outgoing layer and
      // moves the incoming one, so only the partner and the duration change.
      const crossfade = (durationUs: number) => {
        partner.t_start_us = layer.t_end_us - durationUs;
        root.transitions = [{ id: "xf", from_layer: layer.id, to_layer: partner.id,
          duration_us: durationUs, kind: { kind: "Crossfade" }, extended_us: 0 }];
        return structuredClone(summary);
      };
      const prepare = vi.fn(async () => []);
      const engine = new PreviewAudioEngine(graph, () => "source.vconf", prepare);
      try {
        engine.setProject(crossfade(500_000), ROOT_ID); await settle();
        expect(prepare).toHaveBeenCalledOnce();
        engine.setProject(crossfade(300_000), ROOT_ID); await settle();
        expect(prepare, `a ${silence} partner's crossfade still shapes the heard layer's stem`).toHaveBeenCalledTimes(2);
      } finally {
        engine.dispose();
      }
    }
  });

  it("reports a genuine DOMException with its name/message and retries on Play", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    reads.failRead = true;
    const { engine } = setup();
    engine.play(); await settle();
    expect(engine.snapshot()).toMatchObject({ phase: "error", error: "NetworkError: PCM fetch failed" });
    expect(logged).toHaveBeenCalledWith("[weftcut/audio] playback failed: NetworkError: PCM fetch failed");
    reads.failRead = false;
    engine.play(); await settle();
    expect(engine.snapshot().phase).toBe("playing");
    engine.dispose();
  });
});

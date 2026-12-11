// PROTOTYPE (proto/review-compare-live): play a changed range as it was and as
// it is AT ONCE, in the one preview. The baseline is a second scene in the
// preview's Compositor (render/CompareScene.ts) on its own audio transport; the
// live side is the session transport, so the playhead and the timeline follow
// "after" as in any play.
//
// Alignment: both sides start the range's lead-in together (the same lead on
// both), so they reach the range start on the same frame. The side whose span
// is shorter stops on its last frame before its range end (a bounded play
// does exactly that) and waits, silent; when the longer side reaches its range
// end, the shorter one resumes from its range end and both play the tail,
// which matches by construction. Only one side is audible: the other's master
// input sits at zero and a toggle ramps both over 20 ms.
//
// A compare that falls behind (too many late presents in a window) stops and
// replays as the sequential "before" play (reviewCompare.ts).
import { create } from 'zustand'
import { convertFileSrc } from '@/bridge/ipc'
import type { ChangedRange } from '../../shared/review'
import { logEmit, prepareRetimedAudio, reviewBaselineSummary, type MediaSummary, type ProjectSummary } from '../ipc'
import { compositionOrRoot } from '../ipc/compositions'
import { AudioGraph } from '../render/audio/AudioGraph'
import { PreviewAudioEngine } from '../render/audio/PreviewAudioEngine'
import { previewAudioEngine } from '../render/audio/previewAudioSession'
import { comparePreviewCompositor, type CompareLayout, type CompareScene, type CompareSide } from '../render/CompareScene'
import { playbackScaleDiv } from '../render/decoder/playbackResolution'
import { useAppSettingsStore } from '../settings/appSettingsStore'
import { previewRenderTargetId } from '../state/compositionAnchorStore'
import { layerFxState, readyAudioPath } from '../state/audioFxStore'
import { PLAY_LEAD_IN_US, PLAY_TAIL_US } from './rangeWalk'
import { playRangeBeforeSequential } from './reviewCompare'

export type CompareMode = 'sequential' | CompareLayout

const CROSSFADE_S = 0.02
/** Fallback: over the last `WINDOW` presented frames, more than `LATE_LIMIT`
 *  of them late (a rAF gap past 1.5 display periods, or a side painting a stale
 *  frame) stops the live compare. Grace: the first `GRACE_MS` after both
 *  sides start, while rings prime after the seek.
 *  Bench (i5-13400 + RTX 3050, 60 Hz): every case that played well had 0–5
 *  late frames in ~215 (≤ 2.5 %, all at the start); 4K × 3 tracks had 100 %
 *  (the baseline's sessions spilled to software decode). 20 % over one second
 *  sits far from both, and trips about 1.5 s in, inside a 2 s range. */
let WINDOW = 60
let LATE_LIMIT = 0.2
const GRACE_MS = 500

interface LiveCompareState {
  mode: CompareMode
  running: boolean
  audible: CompareSide
  waiting: CompareSide | null
  split: number
  /** One line after a fallback; cleared by the next start. */
  notice: string | null
  refused: string | null
}

export const useCompareLive = create<LiveCompareState>(() => ({
  mode: 'sequential', running: false, audible: 'after', waiting: null, split: 0.5, notice: null, refused: null,
}))

/** Where one side plays: lead-in start, range end, tail end (its own clock). */
interface SidePlan { fromUs: number; rangeEndUs: number; tailEndUs: number; spanUs: number }

export function sidePlans(r: ChangedRange): Record<CompareSide, SidePlan> {
  // The same lead on both sides, so the range starts land on one frame.
  const lead = Math.min(PLAY_LEAD_IN_US, r.t_start_us, r.before_start_us)
  const side = (start: number, end: number): SidePlan => ({
    fromUs: start - lead, rangeEndUs: end, tailEndUs: end + PLAY_TAIL_US, spanUs: Math.max(0, end - start),
  })
  return { after: side(r.t_start_us, r.t_end_us), before: side(r.before_start_us, r.before_end_us) }
}

/** Per-compare measurement, read by the e2e driver (`window.__weftcutCompareLive`). */
export interface CompareStats {
  layout: CompareLayout
  halfDecode: boolean
  frames: number
  /** rAF-to-rAF gaps in ms, every frame of the compare. */
  intervals: number[]
  lateFrames: number
  baseLateSweeps: number
  liveDropped: number
  liveLate: number
  /** Most decode sessions (clip perf rows, both sides) seen at once. */
  maxSessions: number
  /** (after position − its start) − (before position − its start), µs, sampled
   *  while both play: how far apart the two clocks run. */
  skewUs: number[]
  fellBack: boolean
  endedAt: number | null
  /** Skew at the first frame both play, ms; and how long the warm start took. */
  startSkewMs: number | null
  endReason?: string
  warmMs: number
}

interface LiveSession {
  range: ChangedRange
  base: PreviewAudioEngine
  scene: CompareScene
  plans: Record<CompareSide, SidePlan>
  /** `warm`: both transports start silent once, so the real start is warm on
   *  both and they leave their preparation together. */
  phase: 'warm' | 'range' | 'tail'
  warmMs: number
  restoreDiv: number | null
  raf: number
  offs: Array<() => void>
  ownSeek: boolean
  stats: CompareStats
  window: boolean[]
  startedAt: number
  lastFrame: number
}
let session: LiveSession | null = null

let lastStats: CompareStats | null = null
/** Measurement switch: decode both sides at half size (playback resolution ½
 *  or lower for the compare's length). On by default. */
let halfDecode = true

export function setCompareMode(mode: CompareMode): void {
  useCompareLive.setState({ mode })
  if (session && mode !== 'sequential') { session.scene.setLayout(mode); session.stats.layout = mode }
  if (session && mode === 'sequential') endLive(false, 'mode')
}

/** Move the wipe. Crossing the middle hands the sound to the side that now
 *  fills more of the picture (the key still overrides until the next cross). */
export function setWipeSplit(split: number): void {
  const prev = useCompareLive.getState().split
  useCompareLive.setState({ split })
  session?.scene.setSplit(split)
  if (session && session.scene.layout === 'wipe' && (prev < 0.5) !== (split < 0.5)) setAudibleSide(split >= 0.5 ? 'before' : 'after')
}

/** Start a live compare of `range`, or stop the running one. */
export async function toggleLiveCompare(range: ChangedRange): Promise<void> {
  if (session) { endLive(true, 'toggle'); return }
  const mode = useCompareLive.getState().mode
  if (mode === 'sequential') return
  useCompareLive.setState({ notice: null, refused: null })
  const compositor = comparePreviewCompositor()
  if (!compositor) { useCompareLive.setState({ refused: 'no preview' }); return }
  let summary: ProjectSummary | null
  try { summary = await reviewBaselineSummary() } catch (error) { useCompareLive.setState({ refused: String(error) }); return }
  if (!summary) { useCompareLive.setState({ refused: 'no review baseline' }); return }
  const target = previewRenderTargetId() ?? summary.root_id
  if (range.composition_id !== target || !compositionOrRoot(summary, range.composition_id)) {
    useCompareLive.setState({ refused: 'prototype: open the timeline the range is on' }); return
  }
  baselineMedia.clear()
  for (const m of summary.media ?? []) baselineMedia.set(m.id, m)
  const live = previewAudioEngine()
  const base = baselineEngine()
  base.setProject(summary, range.composition_id)
  const plans = sidePlans(range)

  let restoreDiv: number | null = null
  if (halfDecode) {
    const div = playbackScaleDiv(useAppSettingsStore.getState().settings.playback_resolution)
    if (div < 2) { compositor.setPlaybackScaleDiv(2); restoreDiv = div }
  }
  const scene = compositor.setCompare({
    summary, compositionId: range.composition_id, layout: mode,
    timeUs: () => base.positionUs(), playing: () => base.isPlayRequested(),
  })
  if (!scene) { base.dispose(); return }
  scene.setSplit(useCompareLive.getState().split)
  const audible = useCompareLive.getState().audible
  setGain(live, 0, 0)
  setGain(base, 0, 0)
  scene.setBadges({ audible, waiting: null })

  const stats: CompareStats = {
    layout: mode, halfDecode, frames: 0, intervals: [], lateFrames: 0, baseLateSweeps: 0, liveDropped: 0, liveLate: 0,
    maxSessions: 0, skewUs: [], fellBack: false, endedAt: null, startSkewMs: null, warmMs: 0,
  }
  const s: LiveSession = session = {
    range, base, scene, plans, phase: 'warm', warmMs: 0, restoreDiv, raf: 0, offs: [], ownSeek: false, stats,
    window: [], startedAt: performance.now(), lastFrame: 0,
  }
  // The longer side runs straight through to its tail end; the shorter stops
  // on its range end's last frame and waits there (bounded play).
  const longer: CompareSide = plans.after.spanUs >= plans.before.spanUs ? 'after' : 'before'
  const equal = plans.after.spanUs === plans.before.spanUs
  const engineOf = (side: CompareSide) => side === 'after' ? live : base
  const startBoth = (): void => {
    s.ownSeek = true
    live.seek(plans.after.fromUs)
    base.seek(plans.before.fromUs)
    s.ownSeek = false
    for (const side of ['after', 'before'] as const) {
      const bound = equal || side === longer ? plans[side].tailEndUs : plans[side].rangeEndUs
      engineOf(side).play(bound)
    }
  }
  startBoth()
  // Warm start: each transport plays once, silent; the first one ready holds
  // until the other is, then both start again from the lead-in, warm.
  const seen = { after: false, before: false }
  const go = (): void => {
    if (session !== s || s.phase !== 'warm') return
    s.warmMs = performance.now() - s.startedAt
    startBoth()
    s.phase = equal ? 'tail' : 'range'
    s.startedAt = performance.now()
    const side = useCompareLive.getState().audible
    setGain(live, side === 'after' ? 1 : 0, CROSSFADE_S)
    setGain(base, side === 'before' ? 1 : 0, CROSSFADE_S)
  }
  for (const side of ['after', 'before'] as const) {
    const e = engineOf(side)
    s.offs.push(e.onStateChange(st => {
      if (s.phase !== 'warm' || st.phase !== 'playing' || seen[side]) return
      seen[side] = true
      if (seen.after && seen.before) queueMicrotask(go)
      else queueMicrotask(() => { if (s.phase === 'warm') e.pause() })
    }))
  }
  // A seek the user makes leaves the compare. A bounded play's own stop also
  // reports a seek, onto its last frame: not a leave.
  const nearBound = (tUs: number): boolean => [plans.after.rangeEndUs, plans.after.tailEndUs].some(b => Math.abs(tUs - b) < 70_000)
  s.offs.push(live.onSeek(tUs => { if (!s.ownSeek && !nearBound(tUs)) endLive(false, `seek ${tUs}`) }))
  useCompareLive.setState({ running: true, waiting: null })

  const shorter: CompareSide = longer === 'after' ? 'before' : 'after'
  const comp = compositionOrRoot(summary, range.composition_id)!
  const frameUs = 1_000_000 * comp.fps_den / comp.fps_num
  const tick = (now: number): void => {
    if (session !== s) return
    s.raf = requestAnimationFrame(tick)
    if (s.phase === 'warm') return
    const posL = live.positionUs(), posB = base.positionUs()
    const bothPlaying = live.isPlaying() && base.isPlaying()
    if (s.lastFrame > 0 && (live.isPlaying() || base.isPlaying())) {
      const gap = now - s.lastFrame
      stats.intervals.push(gap)
      const baseLate = scene.lateThisSweep > 0
      const late = gap > 1.5 * displayPeriodMs() || baseLate
      stats.frames += 1
      if (late) stats.lateFrames += 1
      if (baseLate) stats.baseLateSweeps += 1
      if (now - s.startedAt > GRACE_MS) {
        s.window.push(late)
        if (s.window.length > WINDOW) s.window.shift()
        const lateShare = s.window.filter(Boolean).length / s.window.length
        if (s.window.length === WINDOW && lateShare > LATE_LIMIT) { fallBack(lateShare); return }
      }
      if (bothPlaying) {
        if (stats.startSkewMs === null) stats.startSkewMs = ((posL - plans.after.fromUs) - (posB - plans.before.fromUs)) / 1000
        // Both clocks from their own start, the freeze taken out of the
        // longer one once the tail runs.
        const expected = s.phase === 'tail' ? plans.after.spanUs - plans.before.spanUs : 0
        stats.skewUs.push((posL - plans.after.fromUs) - (posB - plans.before.fromUs) - expected)
      }
    }
    s.lastFrame = now
    const perf = comparePreviewCompositor()?.getPerfSnapshot()
    if (perf) {
      stats.maxSessions = Math.max(stats.maxSessions, perf.clips.length)
      stats.liveDropped = perf.underrun.droppedFrames ?? stats.liveDropped
      stats.liveLate = perf.underrun.lateFrames ?? stats.liveLate
    }
    if (s.phase === 'range') {
      const waiting = !engineOf(shorter).isPlayRequested() ? shorter : null
      if (waiting !== useCompareLive.getState().waiting) {
        useCompareLive.setState({ waiting })
        scene.setBadges({ audible: useCompareLive.getState().audible, waiting })
      }
      const longPos = longer === 'after' ? posL : posB
      if (longPos >= plans[longer].rangeEndUs) {
        // The longer side crossed its range end: the shorter resumes from its
        // own, so both play the matching tail in step.
        // It starts as far in as the longer side will be once it sounds: its
        // last (warm) preparation, the transport's 10 ms start lead
        // (PreviewAudioEngine START_LEAD_S), and the frame the longer side's
        // snapped position trails its raw clock by. Measured on the bench
        // without the frame: the tail ran 1–2 frames behind.
        const e = engineOf(shorter)
        const prepUs = Math.min(200_000, (e.stats().preparationMs ?? 0) * 1000) + 10_000 + frameUs
        s.ownSeek = true
        e.seek(plans[shorter].rangeEndUs + (longPos - plans[longer].rangeEndUs) + prepUs)
        s.ownSeek = false
        e.play(plans[shorter].tailEndUs)
        s.phase = 'tail'
        useCompareLive.setState({ waiting: null })
        scene.setBadges({ audible: useCompareLive.getState().audible, waiting: null })
      }
    } else if (!live.isPlayRequested() && !base.isPlayRequested()) {
      endLive(true, 'done')
    }
  }
  s.raf = requestAnimationFrame(tick)
}

/** Make `side` the audible one, ramping both inputs over 20 ms. */
export function setAudibleSide(side: CompareSide): void {
  useCompareLive.setState({ audible: side })
  if (!session) return
  session.scene.setBadges({ audible: side, waiting: useCompareLive.getState().waiting })
  if (session.phase === 'warm') return
  setGain(previewAudioEngine(), side === 'after' ? 1 : 0, CROSSFADE_S)
  setGain(session.base, side === 'before' ? 1 : 0, CROSSFADE_S)
  session.scene.setBadges({ audible: side, waiting: useCompareLive.getState().waiting })
}

export function toggleAudibleSide(): void {
  setAudibleSide(useCompareLive.getState().audible === 'after' ? 'before' : 'after')
}

export function liveCompareRunning(): boolean { return session !== null }

export function endLive(park: boolean, reason = 'stop'): void {
  const s = session
  if (!s) return
  session = null
  cancelAnimationFrame(s.raf)
  for (const off of s.offs) off()
  s.stats.endedAt = performance.now()
  s.stats.warmMs = s.warmMs
  s.stats.endReason = reason
  lastStats = s.stats
  const compositor = comparePreviewCompositor()
  compositor?.setCompare(null)
  if (s.restoreDiv !== null) compositor?.setPlaybackScaleDiv(s.restoreDiv)
  const live = previewAudioEngine()
  setGain(live, 1, 0)
  s.base.dispose() // closes its AudioGraph too
  if (park) {
    live.pause()
    live.seek(s.plans.after.fromUs)
  }
  useCompareLive.setState({ running: false, waiting: null })
}

function fallBack(lateShare: number): void {
  const s = session
  if (!s) return
  s.stats.fellBack = true
  const range = s.range
  endLive(false, 'fallback')
  const notice = `Side-by-side compare fell behind (${Math.round(lateShare * 100)}% of frames late); playing Before on its own.`
  useCompareLive.setState({ notice })
  void logEmit({ level: 'warn', category: { kind: 'System' }, source: { kind: 'System' }, message: notice })
  void playRangeBeforeSequential(range)
}

function setGain(engine: PreviewAudioEngine, value: number, rampS: number): void {
  const g = engine.graph.input.gain
  const now = engine.graph.ctx.currentTime
  g.cancelScheduledValues(now)
  if (rampS <= 0) { g.setValueAtTime(value, now); g.value = value; return }
  g.setValueAtTime(g.value, now)
  g.linearRampToValueAtTime(value, now + rampS)
}

/** The display period, from the rAF cadence the ticker sees. */
let periodMs = 1000 / 60
function displayPeriodMs(): number { return periodMs }
if (typeof window !== 'undefined') {
  // Median of the first second of rAF gaps.
  const gaps: number[] = []
  let last = 0
  const probe = (t: number): void => {
    if (last > 0) gaps.push(t - last)
    last = t
    if (gaps.length < 60) { requestAnimationFrame(probe); return }
    gaps.sort((a, b) => a - b)
    periodMs = gaps[30]!
  }
  requestAnimationFrame(probe)
}

function baselineEngine(): PreviewAudioEngine {
  return new PreviewAudioEngine(new AudioGraph(), (layerId, mediaId) => {
    const path = readyAudioPath(layerFxState(layerId)) ?? baselineMedia.get(mediaId)?.conform_path
    return path ? convertFileSrc(path) : null
  }, async (compositionId, signal) => {
    while (true) {
      signal.throwIfAborted()
      const result = await prepareRetimedAudio(compositionId, undefined, true)
      signal.throwIfAborted()
      if (!result.waiting) return result.stems.map(st => ({ ...st, url: convertFileSrc(st.path) }))
      await new Promise<void>(resolve => setTimeout(resolve, 100))
    }
  })
}

const baselineMedia = new Map<string, MediaSummary>()

// e2e / measurement handle. Prototype only.
if (typeof window !== 'undefined') {
  (window as unknown as { __weftcutCompareLive: unknown }).__weftcutCompareLive = {
    stats: () => session?.stats ?? lastStats,
    running: () => session !== null,
    setHalfDecode: (on: boolean) => { halfDecode = on },
    setFallback: (window: number, limit: number) => { WINDOW = window; LATE_LIMIT = limit },
    period: () => periodMs,
    perf: () => {
      const p = comparePreviewCompositor()?.getPerfSnapshot()
      return p ? { sessions: p.clips.length, clips: p.clips.map(c => ({ key: c.layerId.slice(0, 16), kind: c.sourceKind, downgraded: c.downgraded, ring: c.ringSize, queue: c.decodeQueueSize })), sync: p.sync, underrun: p.underrun, compositeMsMax: p.compositeMsMax } : null
    },
    debug: () => {
      if (!session) return null
      const sc = session.scene as unknown as { baseStage: { scale: { x: number }; visible: boolean; children: unknown[] }; liveStage: { scale: { x: number }; position: { x: number } } }
      return { phase: session.phase, live: previewAudioEngine().positionUs(), liveState: previewAudioEngine().snapshot(), base: session.base.positionUs(), baseState: session.base.snapshot(),
        liveGain: previewAudioEngine().graph.input.gain.value, baseGain: session.base.graph.input.gain.value, liveRms: Math.round(previewAudioEngine().graph.meterSnapshot().rmsDb), baseRms: Math.round(session.base.graph.meterSnapshot().rmsDb), audible: useCompareLive.getState().audible, baseScale: sc.baseStage.scale.x, baseChildren: sc.baseStage.children.length, liveScale: sc.liveStage.scale.x, liveX: sc.liveStage.position.x, waiting: useCompareLive.getState().waiting }
    },
    resetPerf: () => comparePreviewCompositor()?.resetPerfPeaks(),
  }
}

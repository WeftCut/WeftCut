import { describe, it, expect } from 'vitest'
import { seededGen, type IdGen } from '../ids'
import { blankProject, type Layer, type LayerParams, type Project, type Transition } from '../model'
import { createActor, type ActorHandle, type ActorLogEntry } from '../actor'
import { applyAddLayer, applyAddTrack, colorParams, defaultTransform, textParamsDefault } from './add'
import { extendLayerTEnd, shrinkLayerTEnd, applyAddTransition, applyRemoveTransition, applyUpdateTransition } from './transitions'
import { frameIndexRound, timeUsAtFrame } from '../snap'
import { isCommandFailure } from '../errors'
import { group, groupedProject, root } from '../__tests__/fixtures/project'
import { buildProjectSummary } from '../summary'
import {
  findNearestCut, transitionChipsForTrack, transitionLeftEdgeClampUs, transitionLeftEdgeDragArgs, transitionRightEdgeClampUs,
  transitionRightEdgeDragArgs, type CutGateComposition,
} from '../../../renderer/timeline/transitions'

const RED = { r: 255, g: 0, b: 0, a: 255 }
const CROSSFADE = { kind: 'Crossfade' as const }
const color = () => colorParams(RED, 1920, 1080)
/** applyAddTransition, id only — for the call sites that don't assert bounces. */
function addT(p: Project, gen: IdGen, from: string, to: string, durUs: number, placement: 'overlap' | 'extend' = 'overlap'): string {
  return applyAddTransition(p, gen, from, to, durUs, CROSSFADE, placement).id
}

/** Two adjacent color layers on @A: A1=[0,2M], A2=[2M,4M]. Returns gen for id-order asserts. */
function twoAdjacent(): { p: Project; gen: IdGen; a1: string; a2: string } {
  const gen = seededGen()
  const p = blankProject(gen, 't') // #1 A #2 B #3 project
  const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), 0, 2_000_000) // #5
  const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), 2_000_000, 4_000_000) // #6
  return { p, gen, a1, a2 }
}
function expectCmd(fn: () => void, code: string) {
  try { fn(); throw new Error(`expected ${code}`) } catch (e) { expect(isCommandFailure(e) && e.err.error).toBe(code) }
}
/** Like expectCmd but returns the full err payload for deep-equality asserts. */
function expectCmdErr(fn: () => void): Record<string, unknown> {
  try { fn() } catch (e) { if (isCommandFailure(e)) return e.err as unknown as Record<string, unknown>; throw e }
  throw new Error('expected a CommandFailure')
}
function layerOf(p: Project, id: string): Layer {
  for (const t of root(p).tracks) { const l = t.layers.find((x) => x.id === id); if (l) return l }
  throw new Error('layer not found')
}
function srcOutOf(p: Project, id: string): number { return (layerOf(p, id).params as { src_out_us: number }).src_out_us }

/** Minimal MediaItem so the tail-handle pre-check sees a real pool entry. */
function addMedia(p: Project, id: string, kind: 'Video' | 'Audio', durationUs: number | null): void {
  p.media_pool[id] = { id, label: null, path_abs: '/x', path_rel: null, kind, metadata: { duration_us: durationUs },
    file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' },
    conform_path: null, waveform_path: null, thumbnails_dir: null }
}
function videoParams(media: string, srcIn: number, srcOut: number): LayerParams {
  return { kind: 'VideoClip', media, src_in_us: srcIn, src_out_us: srcOut, transform: defaultTransform(),
    opacity: { mode: 'Static', value: 1 }, crop: null, flip_h: false, flip_v: false,
    blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0 }
}
function audioParams(media: string, srcIn: number, srcOut: number): LayerParams {
  return { kind: 'Audio', media, src_in_us: srcIn, src_out_us: srcOut,
    gain_db: { mode: 'Static', value: 0 }, pan: { mode: 'Static', value: 0 },
    fade_in_us: 0, fade_out_us: 0, mute: false, role: 'dialogue' }
}
/** VideoClip A1=[0,2M] (media 'm' src 0..2M, media duration mediaDurUs) then Color A2=[2M,4M]. */
function videoThenColor(mediaDurUs: number | null): { p: Project; gen: IdGen; a1: string; a2: string } {
  const gen = seededGen()
  const p = blankProject(gen, 't') // #1 A #2 B #3 project
  addMedia(p, 'm', 'Video', mediaDurUs)
  const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, videoParams('m', 0, 2_000_000), 0, 2_000_000) // #5
  const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), 2_000_000, 4_000_000) // #6
  return { p, gen, a1, a2 }
}

describe('extendLayerTEnd / shrinkLayerTEnd', () => {
  it('extend color layer touches only t_end_us', () => {
    const { p, a1 } = twoAdjacent()
    const l: Layer = layerOf(p, a1)
    const before = structuredClone(l)
    extendLayerTEnd(l, 1_000_000)
    expect(l).toEqual({ ...before, t_end_us: before.t_end_us + 1_000_000 })
  })
  it('extend then shrink an Audio layer touches t_end_us AND src_out_us (saturating at 0)', () => {
    const l: Layer = {
      id: 'y', label: null, t_start_us: 0, t_end_us: 2_000_000, enabled: true, locked: false,
      metadata: {}, effects: [],
      params: { kind: 'Audio', media: 'm', src_in_us: 0, src_out_us: 2_000_000,
        gain_db: { mode: 'Static', value: 0 }, pan: { mode: 'Static', value: 0 },
        fade_in_us: 0, fade_out_us: 0, mute: false, role: 'dialogue' },
    }
    extendLayerTEnd(l, 500_000)
    expect([l.t_end_us, (l.params as { src_out_us: number }).src_out_us]).toEqual([2_500_000, 2_500_000])
    shrinkLayerTEnd(l, 5_000_000) // over-shrink saturates at 0
    expect([l.t_end_us, (l.params as { src_out_us: number }).src_out_us]).toEqual([0, 0])
  })
  it('extend then shrink an ImageOverlay touches t_end_us AND content_window.out_us (saturating at 0)', () => {
    const l: Layer = {
      id: 'x', label: null, t_start_us: 0, t_end_us: 2_000_000, enabled: true, locked: false,
      metadata: {}, effects: [],
      params: { kind: 'ImageOverlay', media: 'm', transform: defaultTransform(), opacity: { mode: 'Static', value: 1 },
        blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0, graphic_role: null, content_window: { in_us: 0, out_us: 2_000_000 } },
    }
    const contentWindow = () => (l.params as { content_window?: { in_us: number; out_us: number } }).content_window
    extendLayerTEnd(l, 500_000)
    expect([l.t_end_us, contentWindow()]).toEqual([2_500_000, { in_us: 0, out_us: 2_500_000 }])
    shrinkLayerTEnd(l, 5_000_000) // over-shrink saturates at 0
    expect([l.t_end_us, contentWindow()]).toEqual([0, { in_us: 0, out_us: 0 }])
  })
})

describe('applyAddTransition', () => {
  it('default overlap placement: the incoming layer moves LEFT by the duration; the outgoing layer is untouched (id #6)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const { id: tid, bounces } = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE) // #7
    expect(tid).toBe('00000000-0000-0000-0000-000000000007')
    expect(bounces).toEqual([]) // no siblings → nothing to bounce
    expect([layerOf(p, a1).t_start_us, layerOf(p, a1).t_end_us]).toEqual([0, 2_000_000]) // A untouched
    expect([layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual([1_000_000, 3_000_000]) // B left by d
    // extended_us = 0: the overlap came from placement, no tail was borrowed.
    expect(root(p).transitions).toEqual([{ id: tid, from_layer: a1, to_layer: a2, duration_us: 1_000_000, kind: CROSSFADE, extended_us: 0 }])
    // Window adjacency: [B.start, A.end] and overlap === duration (validate's rule).
    expect(layerOf(p, a1).t_end_us - layerOf(p, a2).t_start_us).toBe(1_000_000)
  })
  it("explicit placement 'extend': the tail borrow — from_layer extends, positions untouched, full-borrow provenance", () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // #7
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000) // extended by 1M
    expect(layerOf(p, a2).t_start_us).toBe(2_000_000) // B never moves on extend
    // extended_us = duration: the whole overlap is borrowed tail.
    expect(root(p).transitions).toEqual([{ id: tid, from_layer: a1, to_layer: a2, duration_us: 1_000_000, kind: CROSSFADE, extended_us: 1_000_000 }])
  })
  it('already overlapping by exactly duration classifies as overlap under BOTH placements: nothing moves, extended_us 0', () => {
    for (const placement of ['overlap', 'extend'] as const) {
      const { p, gen, a1, a2 } = twoAdjacent()
      layerOf(p, a1).t_end_us = 3_000_000 // hand-position a pre-overlap of 1M (unreachable via the API)
      const tid = addT(p, gen, a1, a2, 1_000_000, placement)
      expect(layerOf(p, a1).t_end_us, placement).toBe(3_000_000) // unchanged
      expect(layerOf(p, a2).t_start_us, placement).toBe(2_000_000) // unchanged
      expect(root(p).transitions.map((t) => t.id)).toEqual([tid])
      expect(root(p).transitions[0].extended_us).toBe(0) // nothing borrowed
    }
  })
  it('gap → TransitionLayersNotAdjacent (no id minted)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a2).t_start_us = 3_000_000; layerOf(p, a2).t_end_us = 5_000_000 // gap [2M..3M]
    expectCmd(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE), 'TransitionLayersNotAdjacent')
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #8, not #8 → no burn
  })
  it('an overlap that is neither 0 nor the duration → TransitionLayersNotAdjacent (no id minted)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a2).t_start_us = 1_500_000 // overlaps A by 500k against d = 1M
    expectCmd(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE), 'TransitionLayersNotAdjacent')
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #7 → no burn
  })
  it('missing from/to layer → LayerNotFound (no id minted)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    expectCmd(() => applyAddTransition(p, gen, 'ghost', a2, 1_000_000, CROSSFADE), 'LayerNotFound')
    expectCmd(() => applyAddTransition(p, gen, a1, 'ghost', 1_000_000, CROSSFADE), 'LayerNotFound')
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #7 → no burn
  })
})

describe('applyAddTransition overlap-placement refusals (all pre-id-mint, never a silent extend fallback)', () => {
  it('d > min(len_A, len_B) → ValidationFailed(TransitionDurationOutOfRange, transition: null); nothing moves, NO id burned', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a2).t_end_us = 2_500_000 // len_B = 500k < d = 1M
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration: 1_000_000 } })
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 2_000_000]) // untouched
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #7 → no burn
  })
  it('d > len_A refuses too (the bound is min over BOTH spans, so B can never cross t = 0 by its own move)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a1).t_start_us = 1_500_000 // len_A = 500k < d = 1M
    expectCmd(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE), 'ValidationFailed')
    expect(layerOf(p, a2).t_start_us).toBe(2_000_000)
  })
  it('d === min(len_A, len_B) is the boundary and succeeds (B lands flush on A.start)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    addT(p, gen, a1, a2, 2_000_000) // d = len_A = len_B = 2M
    expect([layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual([0, 2_000_000])
    expect(root(p).transitions[0].duration_us).toBe(2_000_000)
  })
  it('participants sharing a link → TransitionParticipantsShareLink {from, to}; NO id burned', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    root(p).links.push({ id: 'g', members: [a1, a2].sort() })
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)))
      .toEqual({ error: 'TransitionParticipantsShareLink', from: a1, to: a2 })
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 2_000_000])
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #7 → no burn
  })
  it("shared link does NOT block placement 'extend' (nothing moves there)", () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    root(p).links.push({ id: 'g', members: [a1, a2].sort() })
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    expect(root(p).transitions).toEqual([{ id: tid, from_layer: a1, to_layer: a2, duration_us: 1_000_000, kind: CROSSFADE, extended_us: 1_000_000 }])
  })
  it('shared link does NOT block a pre-overlapped classify: nothing moves, extended_us 0', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    root(p).links.push({ id: 'g', members: [a1, a2].sort() })
    layerOf(p, a1).t_end_us = 3_000_000 // hand-position a pre-overlap of 1M
    const tid = addT(p, gen, a1, a2, 1_000_000)
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([3_000_000, 2_000_000])
    expect(root(p).transitions).toEqual([{ id: tid, from_layer: a1, to_layer: a2, duration_us: 1_000_000, kind: CROSSFADE, extended_us: 0 }])
  })
  it('a link sibling pushed across t = 0 → ValidationFailed(NegativeLayerStart) naming the SIBLING; nothing moves, NO id burned', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    addMedia(p, 'm', 'Audio', 10_000_000)
    // Sibling starts 300k from the origin; the 1M leftward shift would land it at −700k.
    const aud = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 1_000_000), 300_000, 1_300_000) // #7
    root(p).links.push({ id: 'g', members: [a2, aud].sort() })
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'NegativeLayerStart', layer: aud, t_start: -700_000 } })
    expect([layerOf(p, a2).t_start_us, layerOf(p, aud).t_start_us]).toEqual([2_000_000, 300_000]) // untouched
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 5_000_000, 6_000_000)).toBe('00000000-0000-0000-0000-000000000008') // #8 → no burn
  })
})

describe('applyAddTransition overlap placement: geometry consequences', () => {
  it('no implicit ripple: the vacated span stays a gap — no other layer moves', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const c = applyAddLayer(p, gen, root(p).tracks[0].id, color(), 4_000_000, 6_000_000) // downstream, unlinked
    const d = applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 3_000_000) // other lane
    addT(p, gen, a1, a2, 1_000_000)
    expect([layerOf(p, c).t_start_us, layerOf(p, c).t_end_us]).toEqual([4_000_000, 6_000_000]) // unmoved
    expect([layerOf(p, d).t_start_us, layerOf(p, d).t_end_us]).toEqual([0, 3_000_000]) // unmoved
    expect(layerOf(p, a2).t_end_us).toBe(3_000_000) // gap [3M, 4M) left behind — D3
  })
  it('autofit follows the overlap add (max t_end shrinks) and the remove restores it', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    expect(root(p).duration_us).toBe(4_000_000) // from the seed adds
    const tid = addT(p, gen, a1, a2, 1_000_000)
    expect(root(p).duration_us).toBe(3_000_000) // B's end moved left
    applyRemoveTransition(p, tid, gen)
    expect(root(p).duration_us).toBe(4_000_000)
  })
})

describe("applyAddTransition tail-handle pre-check (placement 'extend' only)", () => {
  it('insufficient handle → TransitionInsufficientHandle with available_us; geometry untouched; NO id burned', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_500_000) // handle = 2.5M − src_out 2M = 500k
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE, 'extend')))
      .toEqual({ error: 'TransitionInsufficientHandle', layer: a1, available_us: 500_000 })
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_000_000, 2_000_000]) // untouched
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000)).toBe('00000000-0000-0000-0000-000000000007') // #8, not #8 → no burn
  })
  it('overlap placement never handle-checks: the same zero-handle geometry succeeds by moving B (no source material touched)', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_000_000) // handle = 0
    addT(p, gen, a1, a2, 1_000_000) // default overlap
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_000_000, 2_000_000]) // A untouched
    expect(layerOf(p, a2).t_start_us).toBe(1_000_000)
    expect(root(p).transitions[0].extended_us).toBe(0)
  })
  it('exact-fit handle (available === duration) succeeds', () => {
    const { p, gen, a1, a2 } = videoThenColor(3_000_000) // handle = 1M
    addT(p, gen, a1, a2, 1_000_000, 'extend')
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([3_000_000, 3_000_000])
  })
  it('null media duration = unknowable → unlimited (mirrors SrcRangeExceedsMedia firing only on non-null)', () => {
    const { p, gen, a1, a2 } = videoThenColor(null)
    expect(() => addT(p, gen, a1, a2, 1_000_000, 'extend')).not.toThrow()
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000)
  })
  it('free-duration outgoing (Text) has unlimited handle', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, textParamsDefault('hi', root(p)), 0, 2_000_000)
    const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), 2_000_000, 4_000_000)
    addT(p, gen, a1, a2, 1_000_000, 'extend')
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000)
  })
  it('pre-positioned overlap extends nothing → no handle pre-check even at zero handle', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_000_000) // handle = 0
    layerOf(p, a1).t_end_us = 3_000_000 // hand-position a pre-overlap of 1M (unreachable via the API)
    expect(() => addT(p, gen, a1, a2, 1_000_000, 'extend')).not.toThrow()
  })
})

// Audio transitions (ADR 0177). Every layer edge sits on frames (ADR 0038), so
// an audio crossfade takes the visual geometry: a whole number of frames, and
// at a linked cut exactly its visual partner's overlap.
interface LinkedCut { p: Project; gen: IdGen; spent: () => number; v1: string; v2: string; a1: string; a2: string; cut: number }
/** VideoClip v1 | v2 on @A cut at frame `cutFrame`, each linked to an Audio
 *  partner a1 | a2 on @B cut at the same frame; one 10 s media item. */
function linkedCut(fps = { num: 30, den: 1 }, cutFrame = 60): LinkedCut {
  const inner = seededGen()
  let n = 0
  const gen: IdGen = () => { n += 1; return inner() }
  const p = blankProject(gen, 't')
  root(p).fps = fps
  addMedia(p, 'm', 'Video', 10_000_000)
  const f = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
  const cut = f(cutFrame), end = f(cutFrame * 2)
  const [va, au] = [root(p).tracks[0].id, root(p).tracks[1].id]
  const v1 = applyAddLayer(p, gen, va, videoParams('m', 0, cut), 0, cut)
  const v2 = applyAddLayer(p, gen, va, videoParams('m', cut, end), cut, end)
  const a1 = applyAddLayer(p, gen, au, audioParams('m', 0, cut), 0, cut)
  const a2 = applyAddLayer(p, gen, au, audioParams('m', cut, end), cut, end)
  root(p).links.push({ id: 'l1', members: [v1, a1].sort() }, { id: 'l2', members: [v2, a2].sort() })
  return { p, gen, spent: () => n, v1, v2, a1, a2, cut }
}
const trackOf = (p: Project, id: string) => root(p).tracks.find((t) => t.layers.some((l) => l.id === id))!.id
const audioTransitionOf = (p: Project, a1: string) => root(p).transitions.find((t) => t.from_layer === a1)

describe('linked audio transitions follow their visual transition', () => {
  it('a visual add at a linked cut crosses the audio partners on their own lane with the same overlap', () => {
    const { p, gen, v1, v2, a1, a2 } = linkedCut()
    const { id, bounces } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE)
    const visual = root(p).transitions.find((t) => t.id === id)!
    expect(bounces).toEqual([])
    expect(trackOf(p, a2)).toBe(root(p).tracks[1].id)
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, v2).t_start_us)
    expect(audioTransitionOf(p, a1)).toMatchObject({ to_layer: a2, kind: CROSSFADE, duration_us: visual.duration_us, extended_us: 0 })
  })
  it('at 30000/1001 the audio crossfade equals the visual one through add, update and remove', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut({ num: 30_000, den: 1001 }, 61)
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE)
    const visual = () => root(p).transitions.find((t) => t.id === id)!
    expect(audioTransitionOf(p, a1)!.duration_us).toBe(visual().duration_us)
    applyUpdateTransition(p, id, { duration_us: 500_000 })
    expect(audioTransitionOf(p, a1)!.duration_us).toBe(visual().duration_us)
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, v2).t_start_us)
    applyRemoveTransition(p, id, gen)
    expect(root(p).transitions).toEqual([])
    expect([layerOf(p, v2).t_start_us, layerOf(p, a2).t_start_us]).toEqual([cut, cut])
  })
  it('an extend borrows the audio tail by the same frames, and removal returns both borrows', () => {
    const { p, gen, v1, v2, a1, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')
    expect(layerOf(p, a1).t_end_us).toBe(layerOf(p, v1).t_end_us)
    expect(audioTransitionOf(p, a1)).toMatchObject({ duration_us: 1_000_000, extended_us: 1_000_000 })
    applyRemoveTransition(p, id, gen)
    expect(root(p).transitions).toEqual([])
    expect([layerOf(p, v1).t_end_us, layerOf(p, a1).t_end_us]).toEqual([cut, cut])
  })
  it('removing after a partial borrow restores both cuts: the incoming audio may land over the outgoing audio\'s returning tail', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')
    applyUpdateTransition(p, id, { duration_us: 1_500_000 }) // growth moves the incoming pair left, borrows nothing
    expect(audioTransitionOf(p, a1)).toMatchObject({ duration_us: 1_500_000, extended_us: 1_000_000 })
    applyRemoveTransition(p, id, gen)
    expect(root(p).transitions).toEqual([])
    expect([layerOf(p, v1).t_end_us, layerOf(p, v2).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us])
      .toEqual([cut, cut, cut, cut])
  })
  it('a visual edit moves the audio outgoing end by the same frame count, not the same microseconds', () => {
    // At 30000/1001 one frame is 33 366 µs after frame 67 and 33 367 µs after
    // frame 66: the visual end sits on 67 and the audio end, trimmed one frame
    // shorter through its own transition, on 66.
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const { p, gen, v1, v2, a1, a2 } = linkedCut(fps, 60)
    const { id } = applyAddTransition(p, gen, v1, v2, fr(7), CROSSFADE, 'extend')
    const audio = audioTransitionOf(p, a1)!
    applyUpdateTransition(p, audio.id, { duration_us: fr(6), extended_us: fr(6) })
    expect([layerOf(p, v1).t_end_us, layerOf(p, a1).t_end_us]).toEqual([fr(67), fr(66)])
    applyUpdateTransition(p, id, { duration_us: fr(8), extended_us: fr(8) })
    expect([layerOf(p, v1).t_end_us, layerOf(p, a1).t_end_us]).toEqual([fr(68), fr(67)])
    expect(audioTransitionOf(p, a1)!.duration_us).toBe(layerOf(p, a1).t_end_us - layerOf(p, a2).t_start_us)
  })
  it('removing the visual after the audio borrow was shortened on its own returns only what the audio holds', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')
    const audio = audioTransitionOf(p, a1)!
    applyUpdateTransition(p, audio.id, { duration_us: 500_000 })
    expect(layerOf(p, a1).t_end_us).toBeGreaterThan(cut)
    applyRemoveTransition(p, id, gen)
    expect(root(p).transitions).toEqual([])
    expect([layerOf(p, v1).t_end_us, layerOf(p, v2).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us])
      .toEqual([cut, cut, cut, cut])
  })
  it('removing the visual after the audio borrow was grown on its own restores the audio cut too', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 500_000, CROSSFADE, 'extend')
    applyUpdateTransition(p, audioTransitionOf(p, a1)!.id, { duration_us: 1_000_000, extended_us: 1_000_000 })
    expect(layerOf(p, a1).t_end_us).toBeGreaterThan(layerOf(p, v1).t_end_us)
    applyRemoveTransition(p, id, gen)
    expect(root(p).transitions).toEqual([])
    expect([layerOf(p, v1).t_end_us, layerOf(p, v2).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us])
      .toEqual([cut, cut, cut, cut])
  })
  it('shrinking the visual past the audio\'s own borrow never cuts the audio before its cut', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')
    applyUpdateTransition(p, audioTransitionOf(p, a1)!.id, { duration_us: 500_000 })
    applyUpdateTransition(p, id, { duration_us: 250_000 })
    expect(layerOf(p, a1).t_end_us).toBe(cut)
    expect(layerOf(p, a2).t_start_us).toBe(cut)
    expect(audioTransitionOf(p, a1)).toBeUndefined()
  })
  it('a deliberate tail trim moves both sacred ends by the same frames, whatever each borrowed', () => {
    const { p, gen, v1, v2, a1, cut } = linkedCut()
    const fr = (i: number) => timeUsAtFrame(i, 30, 1)
    const { id } = applyAddTransition(p, gen, v1, v2, fr(30), CROSSFADE, 'extend')
    applyUpdateTransition(p, audioTransitionOf(p, a1)!.id, { duration_us: fr(15) })
    applyUpdateTransition(p, id, { extended_us: -fr(3) })
    expect([layerOf(p, v1).t_end_us, layerOf(p, a1).t_end_us]).toEqual([cut - fr(3), cut - fr(3)])
  })
  it('a visual update short on tail handle changes nothing, linked audio included', () => {
    const { p, gen, v1, v2 } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE)
    const video = layerOf(p, v1).params
    if (video.kind !== 'VideoClip') throw new Error('expected video')
    video.src_out_us = 9_900_000
    const before = structuredClone(p)
    expectCmd(() => applyUpdateTransition(p, id, { extended_us: 500_000 }), 'TransitionInsufficientHandle')
    expect(p).toEqual(before)
  })
  it('an audio partner short on tail handle refuses the extend whole, naming it, with no id spent', () => {
    const { p, gen, spent, v1, v2, a1, cut } = linkedCut()
    addMedia(p, 'short', 'Audio', cut)
    layerOf(p, a1).params = audioParams('short', 0, cut)
    const before = structuredClone(p)
    const ids = spent()
    expect(expectCmdErr(() => applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')))
      .toEqual({ error: 'TransitionInsufficientHandle', layer: a1, available_us: 0 })
    expect(p).toEqual(before)
    expect(spent()).toBe(ids)
  })
  it('a locked incoming audio partner refuses a linked extend before any id, as the overlap placement does', () => {
    const { p, gen, spent, v1, v2, a2 } = linkedCut()
    layerOf(p, a2).locked = true
    const lockedPartner = { error: 'LinkLockedMember', link: 'l2', locked_layer: a2, touched: v2 }
    for (const placement of ['extend', 'overlap'] as const)
      expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, placement))).toEqual(lockedPartner)
  })
  it("audio: 'none' leaves the partners unpaired, and the incoming audio bounces as before", () => {
    const { p, gen, v1, v2, a2 } = linkedCut()
    const { bounces } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'overlap', 'none')
    expect(root(p).transitions).toHaveLength(1)
    expect(bounces.map((b) => b.layer)).toEqual([a2])
  })
  it('partners that do not abut at the visual cut stay unpaired', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    // One frame of slip: the incoming audio starts a frame after the picture.
    const slip = timeUsAtFrame(61, 30, 1)
    layerOf(p, a2).t_start_us = slip
    layerOf(p, a2).params = audioParams('m', slip, layerOf(p, a2).t_end_us)
    expect(layerOf(p, a1).t_end_us).toBe(cut)
    applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE)
    expect(root(p).transitions).toHaveLength(1)
  })
  it('at 30000/1001 every linked step passes the commit, and undo returns to the start', () => {
    const { p, gen, v1, v2, a1 } = linkedCut({ num: 30_000, den: 1001 }, 61)
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    const start = actor.snapshot()
    const add = actor.dispatch('add_transition', { from: v1, to: v2, duration_us: 1_000_000 })
    expect(add.ok).toBe(true)
    const id = (add as { ok: true; value: string }).value
    expect(root(actor.snapshot()).transitions).toHaveLength(2)
    expect(actor.dispatch('update_transition', { transition: id, duration_us: 500_000 }).ok).toBe(true)
    expect(actor.dispatch('update_transition', { transition: id, extended_us: 200_000 }).ok).toBe(true)
    expect(actor.dispatch('remove_transition', { transition: id }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions).toEqual([])
    for (let i = 0; i < 4; i++) expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(start)
    // The audio transition's own removal mints a lane inside the commit.
    expect(actor.dispatch('redo', {}).ok).toBe(true)
    const audio = audioTransitionOf(actor.snapshot(), a1)!
    expect(actor.dispatch('remove_transition', { transition: audio.id }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions.map((t) => t.id)).toEqual([id])
  })
  it('a locked audio lane refuses a linked extend whole; audio none adds the picture alone', () => {
    const { p, gen, v1, v2 } = linkedCut()
    root(p).tracks[1].locked = true
    const before = structuredClone(p)
    expectCmd(() => applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend'), 'TrackLocked')
    expect(p).toEqual(before)
    applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend', 'none')
    expect(root(p).transitions).toHaveLength(1)
  })
  it("the actor's add_transition takes the audio option", () => {
    const { p, gen, v1, v2 } = linkedCut()
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    expect(actor.dispatch('add_transition', { from: v1, to: v2, duration_us: 1_000_000, audio: 'none' }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions).toHaveLength(1)
  })
})

describe('audio transitions on their own never move picture', () => {
  it('two unlinked Audio layers take a crossfade through the visual path: the incoming layer moves left by whole frames', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    addMedia(p, 'm', 'Audio', 10_000_000)
    const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, audioParams('m', 0, 2_000_000), 0, 2_000_000)
    const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, audioParams('m', 2_000_000, 4_000_000), 2_000_000, 4_000_000)
    const result = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)
    expect(layerOf(p, a2).t_start_us).toBe(1_000_000)
    expect(root(p).transitions).toEqual([{ id: result.id, from_layer: a1, to_layer: a2, duration_us: 1_000_000, kind: CROSSFADE, extended_us: 0 }])
  })
  it('an Audio pair refuses Wipe and a mixed pair refuses outright, both before any id is spent', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't') // #1 A #2 B #3 project
    addMedia(p, 'm', 'Audio', 10_000_000)
    const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, audioParams('m', 0, 2_000_000), 0, 2_000_000) // #5
    const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, audioParams('m', 2_000_000, 4_000_000), 2_000_000, 4_000_000) // #6
    const c1 = applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 2_000_000) // #7
    const a3 = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2_000_000), 2_000_000, 4_000_000) // #8
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, { kind: 'Wipe', direction: 'left' })))
      .toEqual({ error: 'TransitionUnsupportedLayerKind', layer: a1, kind: 'Audio' })
    expect(expectCmdErr(() => applyAddTransition(p, gen, c1, a3, 1_000_000, CROSSFADE)))
      .toEqual({ error: 'TransitionUnsupportedLayerKind', layer: a3, kind: 'Audio' })
    expect(root(p).transitions).toEqual([])
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 4_000_000, 5_000_000)).toBe('00000000-0000-0000-0000-000000000009') // #9 → no burn
  })
  it('an audio transition keeps Crossfade on update', () => {
    const { p, gen, v1, v2, a1 } = linkedCut()
    applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE)
    const audio = audioTransitionOf(p, a1)!
    expectCmd(() => applyUpdateTransition(p, audio.id, { kind: { kind: 'Slide', direction: 'left' } }), 'TransitionUnsupportedLayerKind')
    expect(audioTransitionOf(p, a1)!.kind).toEqual(CROSSFADE)
  })
  it('an audio-only add whose placement would move linked picture refuses, naming the picture layer', () => {
    const { p, gen, v2, a1, a2 } = linkedCut()
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)))
      .toEqual({ error: 'AudioTransitionMovesPicture', layer: v2 })
    expect(p).toEqual(before)
  })
  it('an audio transition edit that would move linked picture refuses; one that moves only audio applies', () => {
    const { p, gen, v1, v2, a1, a2 } = linkedCut()
    applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend')
    const audio = audioTransitionOf(p, a1)!
    const before = structuredClone(p)
    // Growth without a new borrow moves the incoming audio left, and its picture with it.
    expectCmd(() => applyUpdateTransition(p, audio.id, { duration_us: 1_500_000 }), 'AudioTransitionMovesPicture')
    expect(p).toEqual(before)
    const starts = [layerOf(p, a2).t_start_us, layerOf(p, v2).t_start_us]
    applyUpdateTransition(p, audio.id, { duration_us: 500_000 }) // returns half the borrow; nobody moves
    expect(audioTransitionOf(p, a1)).toMatchObject({ duration_us: 500_000, extended_us: 500_000 })
    expect([layerOf(p, a2).t_start_us, layerOf(p, v2).t_start_us]).toEqual(starts)
  })
  it('removing an audio transition that would move linked picture returns its borrow and moves the incoming audio to a free lane', () => {
    const { p, gen, v1, v2, a1, a2, cut } = linkedCut()
    const { id } = applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE) // audio d = 1 s, e = 0
    const audio = audioTransitionOf(p, a1)!
    applyUpdateTransition(p, audio.id, { duration_us: 1_500_000, extended_us: 500_000 }) // borrow 0.5 s, start stays
    expect(layerOf(p, a1).t_end_us).toBe(cut + 500_000)
    const starts = [layerOf(p, v2).t_start_us, layerOf(p, a2).t_start_us]
    applyRemoveTransition(p, audio.id, gen)
    expect(root(p).transitions.map((t) => t.id)).toEqual([id])
    expect(layerOf(p, a1).t_end_us).toBe(cut)
    expect([layerOf(p, v2).t_start_us, layerOf(p, a2).t_start_us]).toEqual(starts)
    expect(trackOf(p, a2)).not.toBe(trackOf(p, a1))
  })
})

// Update-routing tests build their fixture with placement 'extend' where the
// scenario needs a live borrow (e = d after add); overlap-add fixtures (e = 0)
// say so. The routing itself is placement-blind — it reads only (d, e).
describe('applyUpdateTransition', () => {
  it('grows duration without an explicit extended_us: the incoming layer moves left, the tail never borrows', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // a1 → 3M, e = 1M
    applyUpdateTransition(p, tid, { duration_us: 1_500_000 })
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000) // sacred-preferring: no new borrow
    expect([layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual([1_500_000, 3_500_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_500_000, extended_us: 1_000_000 })
  })
  it('shrinks duration: returns borrowed tail first; the incoming layer stays while e covers the shrink', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 400_000 })
    expect(layerOf(p, a1).t_end_us).toBe(2_400_000)
    expect(layerOf(p, a2).t_start_us).toBe(2_000_000) // shrink came entirely out of the borrow
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 400_000, extended_us: 400_000 })
  })
  it('shrinks past the borrow: the remainder moves the incoming layer right (mixed provenance)', () => {
    // Pre-overlap of 600k + borrow of 400k: shrink to 500k returns all 400k of
    // borrow first (e′ = 0), then moves B right by the remaining 100k... built
    // via explicit extended_us since no v1 add produces a partial borrow.
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // e = 1M, S = 2M
    applyUpdateTransition(p, tid, { duration_us: 1_000_000, extended_us: 400_000 }) // A.end → 2.4M, B.start → 1.4M
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_400_000, 1_400_000])
    applyUpdateTransition(p, tid, { duration_us: 500_000 })
    // Δd = 500k; borrow covers 400k (A.end back to S = 2M), B moves right 100k.
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 1_500_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 500_000, extended_us: 0 })
  })
  it('e = 0 boundary: shrinking a pure-placement transition moves ONLY the incoming layer', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a1).t_end_us = 3_000_000 // hand-positioned pre-overlap → e = 0, S = 3M
    const tid = addT(p, gen, a1, a2, 1_000_000)
    applyUpdateTransition(p, tid, { duration_us: 500_000 })
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000) // never trimmed — the end is real content
    expect(layerOf(p, a2).t_start_us).toBe(2_500_000)
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 500_000, extended_us: 0 })
  })
  it('explicit extended_us with unchanged duration slides the whole window along the outgoing tail', () => {
    const { p, gen, a1, a2 } = videoThenColor(4_000_000) // handle 2M
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // A.end 3M, e = 1M, S = 2M
    applyUpdateTransition(p, tid, { extended_us: 500_000 })
    // e′ = 500k: A.end returns to 2.5M and B follows to keep d = 1M.
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_500_000, 2_500_000])
    expect(layerOf(p, a2).t_start_us).toBe(1_500_000)
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_000_000, extended_us: 500_000 })
  })
  it('explicit extended_us above duration → InvalidArgument; a small negative rounds to frame 0 and returns the whole borrow', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    const err = expectCmdErr(() => applyUpdateTransition(p, tid, { extended_us: 1_500_000 }))
    expect([err.error, err.field]).toEqual(['InvalidArgument', 'extended_us'])
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([3_000_000, 2_000_000])
    // −1 µs is a LEGAL explicit target (spec D6): it rounds to frame 0, so
    // e′ = 0 — A.end returns to S and B follows left to keep d. The negative
    // request never lands negative in the store.
    applyUpdateTransition(p, tid, { extended_us: -1 })
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 1_000_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_000_000, extended_us: 0 })
  })
  it('kind-only patch is a pure field swap — geometry untouched', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { kind: { kind: 'Wipe', direction: 'left' } })
    expect(root(p).transitions[0].kind).toEqual({ kind: 'Wipe', direction: 'left' })
    expect([layerOf(p, a1).t_end_us, root(p).transitions[0].duration_us]).toEqual([3_000_000, 1_000_000])
  })
  it('one patch may change duration AND kind together', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 500_000, kind: { kind: 'Slide', direction: 'up' } })
    expect(layerOf(p, a1).t_end_us).toBe(2_500_000)
    expect(root(p).transitions[0]).toEqual({ id: tid, from_layer: a1, to_layer: a2, duration_us: 500_000, kind: { kind: 'Slide', direction: 'up' }, extended_us: 500_000 })
  })
  it('TransitionInsufficientHandle fires ONLY on e′ > e: implicit growth at zero handle succeeds, explicit borrow fails', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_500_000) // handle 500k
    const tid = addT(p, gen, a1, a2, 500_000, 'extend') // consumes it all: src_out → 2.5M, e = 500k
    // Implicit growth keeps e′ = e — no source material is touched, so the
    // exhausted handle is irrelevant: B opens the overlap by moving left.
    applyUpdateTransition(p, tid, { duration_us: 1_000_000 })
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_500_000, 2_500_000])
    expect(layerOf(p, a2).t_start_us).toBe(1_500_000)
    // Explicit borrow growth (e′ > e) is the one handle-consuming path.
    expect(expectCmdErr(() => applyUpdateTransition(p, tid, { extended_us: 1_000_000 })))
      .toEqual({ error: 'TransitionInsufficientHandle', layer: a1, available_us: 0 })
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1), layerOf(p, a2).t_start_us]).toEqual([2_500_000, 2_500_000, 1_500_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_000_000, extended_us: 500_000 })
  })
  it('explicit borrow growth within the handle extends the tail AND src_out_us; the incoming layer holds still', () => {
    const { p, gen, a1, a2 } = videoThenColor(4_000_000) // handle 2M
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // src_out → 3M, e = 1M
    applyUpdateTransition(p, tid, { duration_us: 1_500_000, extended_us: 1_500_000 }) // borrow delta 500k ≤ 4M − 3M
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([3_500_000, 3_500_000])
    expect(layerOf(p, a2).t_start_us).toBe(2_000_000) // full-borrow growth: B never moves
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_500_000, extended_us: 1_500_000 })
  })
  it('duration must stay > 0 → ValidationFailed(TransitionDurationOutOfRange); geometry untouched', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    expect(expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 0 })))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: tid, duration: 0 } })
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000)
  })
  it('empty and same-duration patches are no-ops', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, {})
    applyUpdateTransition(p, tid, { duration_us: 1_000_000 })
    expect([layerOf(p, a1).t_end_us, root(p).transitions[0].duration_us]).toEqual([3_000_000, 1_000_000])
  })
  it('unknown id → TransitionNotFound', () => {
    const { p } = twoAdjacent()
    expectCmd(() => applyUpdateTransition(p, 'ghost', { duration_us: 500_000 }), 'TransitionNotFound')
  })
})

// The chip's right edge dragged left past S sends (d′ = R − B.start,
// e′ = R − S < 0) in one patch — the genuine tail trim of spec D6.
describe('applyUpdateTransition explicit negative extended_us (right-edge tail trim)', () => {
  it('trims A to exactly R with src_out in sync; B.start untouched; stored e′ = 0; d′ = R − B.start', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_500_000)
    const tid = addT(p, gen, a1, a2, 1_000_000) // overlap: B [1M,3M], S = A.end = 2M, e = 0
    applyUpdateTransition(p, tid, { duration_us: 500_000, extended_us: -500_000 }) // R = 1.5M < S
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([1_500_000, 1_500_000])
    expect(layerOf(p, a2).t_start_us).toBe(1_000_000)
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 500_000, extended_us: 0 })
  })
  it('a negative e′ whose paired d′ rounds under 1 frame refuses (InvalidArgument on duration_us), state untouched', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_500_000)
    const tid = addT(p, gen, a1, a2, 1_000_000)
    const err = expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 10_000, extended_us: -990_000 }))
    expect([err.error, err.field]).toEqual(['InvalidArgument', 'duration_us'])
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1), layerOf(p, a2).t_start_us]).toEqual([2_000_000, 2_000_000, 1_000_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_000_000, extended_us: 0 })
  })
  it('round-trip: right-edge borrow → trim past S → remove restores adjacency at the NEW sacred end', () => {
    const { p, gen, a1, a2 } = videoThenColor(4_000_000)
    const tid = addT(p, gen, a1, a2, 1_000_000) // B [1M,3M], S = 2M
    applyUpdateTransition(p, tid, { duration_us: 1_500_000, extended_us: 500_000 }) // borrow: A.end → 2.5M
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_500_000, 2_500_000])
    applyUpdateTransition(p, tid, { duration_us: 800_000, extended_us: -200_000 }) // trim past S: R = 1.8M
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([1_800_000, 1_800_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 800_000, extended_us: 0 })
    // The trim moved the sacred end itself, so remove does NOT undo it: e = 0
    // routes the whole restore through B, landing flush on the NEW end.
    applyRemoveTransition(p, tid, gen)
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([1_800_000, 1_800_000])
    expect(layerOf(p, a2).t_start_us).toBe(1_800_000)
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, a1).t_end_us) // adjacency exact
  })
})

// ── the composition frame grid ───────────────────────────────────────────────
// The spec's full rate matrix. The 1001-denominator rates are where the bug
// bites: `canonical(k) + canonical(n) != canonical(k + n)`, so a duration has to
// be measured FROM the cut or the endpoint leaves the grid.
const RATES: Array<[number, number]> = [
  [24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1],
]

/** Two adjacent color layers at `num/den`, cut on frame `cutFrame`, each
 *  `spanFrames` long — so every endpoint starts canonical. */
function adjacentAt(num: number, den: number, cutFrame: number, spanFrames: number): { p: Project; gen: IdGen; a1: string; a2: string; cutUs: number } {
  const gen = seededGen()
  const p = blankProject(gen, 't') // #1 A #2 B #3 project
  root(p).fps = { num, den }
  const at = (f: number) => timeUsAtFrame(f, num, den)
  const cutUs = at(cutFrame)
  const a1 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), at(cutFrame - spanFrames), cutUs) // #5
  const a2 = applyAddLayer(p, gen, root(p).tracks[0].id, color(), cutUs, at(cutFrame + spanFrames)) // #6
  return { p, gen, a1, a2, cutUs }
}
const isCanonical = (us: number, num: number, den: number) => timeUsAtFrame(frameIndexRound(us, num, den), num, den) === us
/** validate.ts's `overlap` for a transition, re-derived here so the rule is
 *  asserted without importing the validator. */
function overlapUs(p: Project, tr: Transition): number {
  const from = layerOf(p, tr.from_layer)
  const to = layerOf(p, tr.to_layer)
  return Math.max(Math.min(from.t_end_us, to.t_end_us) - Math.max(from.t_start_us, to.t_start_us), 0)
}
/** The update-side grid contract: the window [B.start, A.end] spans exactly
 *  `frameIndexRound(requested)` frames, both participants' endpoints are
 *  canonical, and overlap === duration_us. Anchor-free (unlike expectOnGrid)
 *  because update moves BOTH edges relative to the sacred end, so the original
 *  cut frame is not where the window lives any more. */
function expectWindowOnGrid(p: Project, tid: string, num: number, den: number, requestedUs: number): void {
  const tr = root(p).transitions.find((t) => t.id === tid)!
  const frames = frameIndexRound(requestedUs, num, den)
  const from = layerOf(p, tr.from_layer)
  const to = layerOf(p, tr.to_layer)
  for (const t of [from.t_start_us, from.t_end_us, to.t_start_us, to.t_end_us]) expect(isCanonical(t, num, den)).toBe(true)
  expect(frameIndexRound(from.t_end_us, num, den) - frameIndexRound(to.t_start_us, num, den)).toBe(frames)
  expect(tr.duration_us).toBe(from.t_end_us - to.t_start_us)
  expect(overlapUs(p, tr)).toBe(tr.duration_us)
}

/** Duration spans whole frames from the cut, both endpoints stay canonical,
 *  overlap === duration_us — asserted together. */
function expectOnGrid(p: Project, tid: string, num: number, den: number, cutFrame: number, requestedUs: number): void {
  const tr = root(p).transitions.find((t) => t.id === tid)!
  const frames = frameIndexRound(requestedUs, num, den)
  expect(frames).toBeGreaterThanOrEqual(1)
  // duration spans exactly `frames` grid intervals measured from the cut
  expect(tr.duration_us).toBe(timeUsAtFrame(cutFrame + frames, num, den) - timeUsAtFrame(cutFrame, num, den))
  // both participants' endpoints stayed on the grid
  for (const id of [tr.from_layer, tr.to_layer]) {
    expect(isCanonical(layerOf(p, id).t_start_us, num, den)).toBe(true)
    expect(isCanonical(layerOf(p, id).t_end_us, num, den)).toBe(true)
  }
  // validate.ts's overlap === duration_us rule
  expect(overlapUs(p, tr)).toBe(tr.duration_us)
}

describe('transition durations enter the composition frame grid', () => {
  it.each(RATES)("%i/%i: an off-grid extend-add duration snaps to whole frames FORWARD from the cut at every cut phase", (num, den) => {
    // Several cut phases: at 1001-denominator rates the ±1 µs error in
    // `canonical(k) + canonical(n)` depends on k, so one phase proves nothing.
    for (const cutFrame of [60, 61, 67, 601]) {
      const { p, gen, a1, a2 } = adjacentAt(num, den, cutFrame, 60)
      const tid = addT(p, gen, a1, a2, 500_000, 'extend')
      expectOnGrid(p, tid, num, den, cutFrame, 500_000)
      expect(layerOf(p, a1).t_end_us).toBe(timeUsAtFrame(cutFrame + frameIndexRound(500_000, num, den), num, den))
    }
  })

  it.each(RATES)('%i/%i: an overlap add measures the duration BACKWARD from the cut; B lands on the canonical boundary, A untouched', (num, den) => {
    // The mirror of the forward test above: B.start′ must be the canonical
    // boundary `frames` BELOW the cut, so the window [B.start′, A.end] spans
    // whole frames between canonical endpoints at every cut phase.
    for (const cutFrame of [60, 61, 67, 601]) {
      const { p, gen, a1, a2, cutUs } = adjacentAt(num, den, cutFrame, 60)
      const frames = frameIndexRound(500_000, num, den)
      const tid = addT(p, gen, a1, a2, 500_000)
      const tr = root(p).transitions.find((t) => t.id === tid)!
      expect(layerOf(p, a1).t_end_us).toBe(cutUs) // A untouched
      expect(layerOf(p, a2).t_start_us).toBe(timeUsAtFrame(cutFrame - frames, num, den))
      expect(tr.duration_us).toBe(cutUs - timeUsAtFrame(cutFrame - frames, num, den)) // backward distance
      expect(tr.extended_us).toBe(0)
      for (const id of [a1, a2]) {
        expect(isCanonical(layerOf(p, id).t_start_us, num, den)).toBe(true)
        expect(isCanonical(layerOf(p, id).t_end_us, num, den)).toBe(true)
      }
      expect(overlapUs(p, tr)).toBe(tr.duration_us) // validate's overlap === duration rule
    }
  })

  it.each(RATES)('%i/%i: 1 frame / 10 s / 10 min / 1 h / 24 h durations all land on whole frames', (num, den) => {
    const requests = [timeUsAtFrame(1, num, den), 10_000_000, 600_000_000, 3_600_000_000, 86_400_000_000]
    for (const requestedUs of requests) {
      const frames = frameIndexRound(requestedUs, num, den)
      const cutFrame = frames + 10 // both layers longer than the overlap
      const { p, gen, a1, a2 } = adjacentAt(num, den, cutFrame, cutFrame)
      const tid = addT(p, gen, a1, a2, requestedUs, 'extend')
      expectOnGrid(p, tid, num, den, cutFrame, requestedUs)
    }
  })

  it.each(RATES)('%i/%i: update_transition snaps the new duration; both moved edges stay canonical', (num, den) => {
    const cutFrame = 60
    const { p, gen, a1, a2 } = adjacentAt(num, den, cutFrame, 60)
    const tid = addT(p, gen, a1, a2, 500_000, 'extend')
    // Grow then shrink then an explicit-borrow patch: every window the routing
    // can produce spans whole frames between canonical endpoints.
    for (const patch of [{ duration_us: 777_777 }, { duration_us: 250_001 }, { duration_us: 500_000, extended_us: 250_001 }]) {
      applyUpdateTransition(p, tid, patch)
      expectWindowOnGrid(p, tid, num, den, patch.duration_us)
    }
  })

  it.each(RATES)('%i/%i: extend add → grow → explicit borrow → shrink → remove is the identity on BOTH layers', (num, den) => {
    // The inverse-op round-trip (ADR 0048): the sacred end never moves, so remove
    // restores adjacency exactly — at fractional rates too, where any bare-µs
    // arithmetic would drift ±1 µs per hop.
    const { p, gen, a1, a2 } = adjacentAt(num, den, 61, 60)
    const before = [layerOf(p, a1).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]
    const tid = addT(p, gen, a1, a2, 500_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 777_777 })                          // B left
    applyUpdateTransition(p, tid, { duration_us: 777_777, extended_us: 300_000 })    // borrow returns partially, B follows
    applyUpdateTransition(p, tid, { duration_us: 250_001 })                          // borrow drains, B right
    applyRemoveTransition(p, tid, gen)
    expect([layerOf(p, a1).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual(before)
    // Adjacency restored EXACTLY: B.start′ = S = A.end′.
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, a1).t_end_us)
  })

  it.each(RATES)('%i/%i: overlap add → remove is the identity on BOTH layers and every track (e = 0 routes the whole restore through B)', (num, den) => {
    const { p, gen, a1, a2 } = adjacentAt(num, den, 61, 60)
    const before = [layerOf(p, a1).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]
    const tracksBefore = JSON.stringify(root(p).tracks)
    const tid = addT(p, gen, a1, a2, 500_000)
    applyRemoveTransition(p, tid, gen)
    expect([layerOf(p, a1).t_start_us, layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual(before)
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, a1).t_end_us)
    expect(JSON.stringify(root(p).tracks)).toBe(tracksBefore)
  })

  it.each(RATES)('%i/%i: a duration under half a frame fails InvalidArgument — never a 0-length transition', (num, den) => {
    const { p, gen, a1, a2 } = adjacentAt(num, den, 60, 60)
    const before = layerOf(p, a1).t_end_us
    // `ceil(canonical(1) / 2) - 1` is under half a frame at every rate here.
    for (const requestedUs of [1, Math.ceil(timeUsAtFrame(1, num, den) / 2) - 1]) {
      // Both placements refuse identically — the frames gate runs before the branch.
      for (const placement of ['overlap', 'extend'] as const) {
        const err = expectCmdErr(() => applyAddTransition(p, gen, a1, a2, requestedUs, CROSSFADE, placement))
        expect(err.error).toBe('InvalidArgument')
        expect(err.field).toBe('duration_us')
      }
    }
    expect([layerOf(p, a1).t_end_us, root(p).transitions.length]).toEqual([before, 0])
    // #8, not #8+ → neither rejection minted an id
    expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, timeUsAtFrame(30, num, den))).toBe('00000000-0000-0000-0000-000000000007')
  })

  it('30 fps half-frame boundary: 16666 µs is rejected, 16667 µs becomes exactly 1 frame (B moves left one frame)', () => {
    const { p, gen, a1, a2, cutUs } = adjacentAt(30, 1, 60, 60)
    expectCmd(() => applyAddTransition(p, gen, a1, a2, 16_666, CROSSFADE), 'InvalidArgument')
    const tid = addT(p, gen, a1, a2, 16_667)
    expect(root(p).transitions.find((t) => t.id === tid)!.duration_us).toBe(cutUs - timeUsAtFrame(59, 30, 1))
    expect(layerOf(p, a1).t_end_us).toBe(cutUs) // A untouched — overlap placement
    expect(layerOf(p, a2).t_start_us).toBe(timeUsAtFrame(59, 30, 1))
  })

  it('update_transition: a sub-half-frame request fails InvalidArgument and moves nothing', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    const err = expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 16_666 }))
    expect([err.error, err.field]).toEqual(['InvalidArgument', 'duration_us'])
    expect([layerOf(p, a1).t_end_us, root(p).transitions[0].duration_us]).toEqual([3_000_000, 1_000_000])
  })

  it('a request that snaps to the CURRENT duration and extension is a full no-op (nothing moves)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 1_000_010 }) // same 30 frames at 30 fps
    applyUpdateTransition(p, tid, { duration_us: 999_995, extended_us: 1_000_012 }) // both round to the current values
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([3_000_000, 2_000_000])
    expect(root(p).transitions[0]).toMatchObject({ duration_us: 1_000_000, extended_us: 1_000_000 })
  })
})

describe('the tail-handle pre-check reads the SNAPPED duration', () => {
  it('accepts a request whose raw µs exceeds the handle but whose snapped duration fits', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_500_000) // handle = 500_000
    addT(p, gen, a1, a2, 510_000, 'extend') // snaps to 15 frames = 500_000
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_500_000, 2_500_000])
    expect(root(p).transitions[0].duration_us).toBe(500_000)
  })
  it('rejects a request whose raw µs fits but whose snapped duration does not', () => {
    const { p, gen, a1, a2 } = videoThenColor(2_497_000) // handle = 497_000
    expect(expectCmdErr(() => applyAddTransition(p, gen, a1, a2, 495_000, CROSSFADE, 'extend'))) // snaps UP to 500_000
      .toEqual({ error: 'TransitionInsufficientHandle', layer: a1, available_us: 497_000 })
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_000_000, 2_000_000])
  })
})

describe('applyRemoveTransition', () => {
  it('full borrow (e = d, extend add): shrinks from_layer back; the incoming layer never moved so it stays', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000)
    applyRemoveTransition(p, tid, gen)
    expect(layerOf(p, a1).t_end_us).toBe(2_000_000) // borrow returned exactly
    expect(layerOf(p, a2).t_start_us).toBe(2_000_000) // m = d − e = 0
    expect(root(p).transitions).toEqual([])
  })
  it('pure placement (e = 0): trims NOTHING off the outgoing layer; the incoming layer moves right by d', () => {
    // The live defect this routing fixes: the old remove unconditionally shrank
    // the outgoing tail, cutting real content on a pre-positioned overlap.
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a1).t_end_us = 3_000_000 // hand-positioned pre-overlap → e = 0
    const tid = addT(p, gen, a1, a2, 1_000_000)
    applyRemoveTransition(p, tid, gen)
    expect(layerOf(p, a1).t_end_us).toBe(3_000_000) // real content untouched
    expect([layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual([3_000_000, 5_000_000])
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, a1).t_end_us) // adjacency restored exactly
  })
  it('mixed provenance: returns e to the tail (src_out in sync) and moves the incoming layer right by d − e', () => {
    const { p, gen, a1, a2 } = videoThenColor(4_000_000)
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // A.end 3M, src_out 3M, e = 1M
    applyUpdateTransition(p, tid, { duration_us: 1_000_000, extended_us: 500_000 }) // A.end 2.5M, B.start 1.5M
    // B lands flush against A's shrunk-back tail. The restore pre-check judges
    // against A's POST-restore end, or every extend-flavoured remove with
    // m > 0 would refuse against A's stale tail.
    applyRemoveTransition(p, tid, gen)
    expect([layerOf(p, a1).t_end_us, srcOutOf(p, a1)]).toEqual([2_000_000, 2_000_000]) // back to the sacred end
    expect([layerOf(p, a2).t_start_us, layerOf(p, a2).t_end_us]).toEqual([2_000_000, 4_000_000]) // original geometry
  })
  it('unknown id → TransitionNotFound', () => {
    const { p, gen } = twoAdjacent()
    expectCmd(() => applyRemoveTransition(p, 'ghost', gen), 'TransitionNotFound')
  })
  it('a locked outgoing clip holding nothing but borrowed material refuses before anything is written', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend') // a1 → [0, 3M]
    Object.assign(layerOf(p, a1), { t_start_us: 2_000_000, locked: true }) // the in-edge trimmed to the overlap start
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyRemoveTransition(p, tid, gen))).toEqual({ error: 'LayerLocked', layer: a1 })
    expect(p).toEqual(before)
  })
})

// The outgoing clip can hold nothing but borrowed material: a split exactly at
// the overlap start (the Blade snaps there) or a trim of its in-edge to it.
// Removing the transition returns everything it borrowed, so nothing of that
// clip is left and the clip goes, as a delete takes it.
describe('remove_transition when the outgoing clip is nothing but borrowed material', () => {
  function borrowedActor() {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'borrowed')
    const logged: ActorLogEntry[] = []
    const actor = createActor({ initial, idGen, clock: () => '<TS>', emitLog: (e) => logged.push(e) })
    const track = root(initial).tracks[0].id
    const add = (s: number, e: number) => ok(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: s, t_end_us: e })) as string
    const a = add(0, 2_000_000)
    const b = add(2_000_000, 4_000_000)
    const tid = ok(actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000, placement: 'extend' })) as string // a → [0, 3M]
    return { actor, logged, track, a, b, tid }
  }
  function ok(r: { ok: true; value: unknown } | { ok: false; error: unknown }): unknown {
    if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`)
    return r.value
  }
  const spans = (p: Project, track: string) =>
    root(p).tracks.find((t) => t.id === track)!.layers.map((l) => [l.id, l.t_start_us, l.t_end_us])
  const memberSets = (p: Project) => root(p).links.map((l) => [...l.members].sort())

  it('a split at the overlap start, then remove: the tail goes, the head abuts the incoming clip, and one undo brings both back', () => {
    const { actor, logged, track, a, b, tid } = borrowedActor()
    const { left, right } = ok(actor.dispatch('split_layer', { layer: a, at_t_us: 2_000_000, escape_link: false })) as { left: string; right: string }
    expect(root(actor.snapshot()).transitions).toMatchObject([{ id: tid, from_layer: right, extended_us: 1_000_000 }])
    const before = actor.snapshot()
    const len = actor.historyView(50).len
    ok(actor.dispatch('remove_transition', { transition: tid }))
    expect(spans(actor.snapshot(), track)).toEqual([[left, 0, 2_000_000], [b, 2_000_000, 4_000_000]])
    expect(root(actor.snapshot()).transitions).toEqual([])
    expect(actor.historyView(50).len).toBe(len + 1)
    expect(logged).toEqual([]) // nothing was dropped behind the user's back
    ok(actor.dispatch('undo', {}))
    expect(actor.snapshot()).toEqual(before)
  })

  it('a trim of the in-edge to the overlap start, then remove: the whole clip goes', () => {
    const { actor, logged, track, a, b, tid } = borrowedActor()
    ok(actor.dispatch('trim_layer', { layer: a, edge: 'in', new_t_us: 2_000_000 }))
    const before = actor.snapshot()
    ok(actor.dispatch('remove_transition', { transition: tid }))
    expect(spans(actor.snapshot(), track)).toEqual([[b, 2_000_000, 4_000_000]])
    expect(root(actor.snapshot()).transitions).toEqual([])
    expect(logged).toEqual([])
    ok(actor.dispatch('undo', {}))
    expect(actor.snapshot()).toEqual(before)
  })

  it('a clip one frame longer than its borrow keeps that frame', () => {
    const { actor, track, a, b, tid } = borrowedActor()
    const { num, den } = root(actor.snapshot()).fps
    const oneFrameIn = timeUsAtFrame(frameIndexRound(2_000_000, num, den) - 1, num, den)
    const { left, right } = ok(actor.dispatch('split_layer', { layer: a, at_t_us: oneFrameIn, escape_link: false })) as { left: string; right: string }
    ok(actor.dispatch('remove_transition', { transition: tid }))
    expect(spans(actor.snapshot(), track)).toEqual([[left, 0, oneFrameIn], [right, oneFrameIn, 2_000_000], [b, 2_000_000, 4_000_000]])
  })

  it('a locked tail refuses the removal as LayerLocked and changes nothing', () => {
    const { actor, a, tid } = borrowedActor()
    const { right } = ok(actor.dispatch('split_layer', { layer: a, at_t_us: 2_000_000, escape_link: false })) as { left: string; right: string }
    ok(actor.dispatch('update_layer', { layer: right, patch: { locked: true } }))
    const before = actor.snapshot()
    const r = actor.dispatch('remove_transition', { transition: tid })
    expect(r).toMatchObject({ ok: false, error: { error: 'LayerLocked', layer: right } })
    expect(actor.snapshot()).toBe(before)
  })

  it('an update that keeps the transition never removes its outgoing clip: returning the whole borrow while keeping the window is refused', () => {
    const { actor, a, tid } = borrowedActor()
    ok(actor.dispatch('trim_layer', { layer: a, edge: 'in', new_t_us: 2_000_000 }))
    const before = actor.snapshot()
    const r = actor.dispatch('update_transition', { transition: tid, extended_us: 0 })
    expect(r).toMatchObject({ ok: false, error: { error: 'ValidationFailed', detail: { rule: 'InvalidLayerRange', layer: a } } })
    expect(actor.snapshot()).toBe(before)
  })

  /** Linked picture and sound, each pair crossing with its own transition. */
  function linkedBorrowedActor() {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'borrowed-av')
    const logged: ActorLogEntry[] = []
    const actor = createActor({ initial, idGen, clock: () => '<TS>', emitLog: (e) => logged.push(e) })
    const AV = '00000000-0000-0000-0000-0000000000ab'
    ok(actor.dispatch('add_media', { id: AV, kind: 'Video', duration_us: 60_000_000, with_audio: true }))
    const [vRoll, aRoll] = root(initial).tracks.map((t) => t.id)
    const clip = (track: string, kind: 'video' | 'audio', s: number, e: number) =>
      ok(actor.dispatch('add_layer', { track, kind, media: AV, src_in_us: s, src_out_us: e, t_start_us: s, t_end_us: e })) as string
    const v1 = clip(vRoll, 'video', 0, 2_000_000), v2 = clip(vRoll, 'video', 2_000_000, 4_000_000)
    const a1 = clip(aRoll, 'audio', 0, 2_000_000), a2 = clip(aRoll, 'audio', 2_000_000, 4_000_000)
    ok(actor.dispatch('links_create', { layers: [v1, a1] }))
    ok(actor.dispatch('links_create', { layers: [v2, a2] }))
    const tid = ok(actor.dispatch('add_transition', { from: v1, to: v2, duration_us: 1_000_000, placement: 'extend' })) as string
    return { actor, logged, vRoll, aRoll, v1, v2, a1, a2, tid }
  }

  it('linked picture and sound split at the overlap start: removing the visual transition takes both tails and the audio crossfade', () => {
    const { actor, logged, vRoll, aRoll, v1, v2, a1, a2, tid } = linkedBorrowedActor()
    ok(actor.dispatch('split_layer', { layer: v1, at_t_us: 2_000_000, escape_link: false }))
    expect(root(actor.snapshot()).transitions).toHaveLength(2)
    const before = actor.snapshot()
    ok(actor.dispatch('remove_transition', { transition: tid }))
    const p = actor.snapshot()
    expect(spans(p, vRoll)).toEqual([[v1, 0, 2_000_000], [v2, 2_000_000, 4_000_000]])
    expect(spans(p, aRoll)).toEqual([[a1, 0, 2_000_000], [a2, 2_000_000, 4_000_000]])
    expect(root(p).transitions).toEqual([])
    expect(memberSets(p)).toEqual(memberSets(before).filter((m) => m.includes(v1) || m.includes(v2))) // the tails' link went with them
    expect(logged).toEqual([])
    ok(actor.dispatch('undo', {}))
    expect(actor.snapshot()).toEqual(before)
  })

  it('a marker anchored to the borrowed clip goes with it, named in the status log, and undo brings it back', () => {
    const { actor, logged, v1, v2, a2, tid } = linkedBorrowedActor()
    ok(actor.dispatch('trim_layer', { layer: v1, edge: 'in', new_t_us: 2_000_000 })) // the link trims a1 with it
    const marker = ok(actor.dispatch('add_marker', { t_us: 2_500_000, label: 'borrowed', anchor: { layer: v1, src_us: 2_500_000 } })) as string
    const before = actor.snapshot()
    ok(actor.dispatch('remove_transition', { transition: tid }))
    const p = actor.snapshot()
    expect(root(p).markers).toEqual([])
    expect(logged.map((e) => e.details)).toMatchObject([{ kind: 'MarkerReconcileDrop', marker, layer: v1 }])
    expect(memberSets(p)).toEqual([[v2, a2].sort()])
    ok(actor.dispatch('undo', {}))
    expect(actor.snapshot()).toEqual(before)
  })

  it('shortening a visual transition past what its audio partner holds of its own removes that audio clip with its crossfade', () => {
    const { actor, logged, vRoll, aRoll, v1, v2, a1, a2, tid } = linkedBorrowedActor()
    ok(actor.dispatch('trim_layer', { layer: v1, edge: 'in', new_t_us: 2_000_000 })) // the link trims a1 with it
    const audio = root(actor.snapshot()).transitions.find((t) => t.from_layer === a1)!
    ok(actor.dispatch('update_transition', { transition: audio.id, duration_us: 500_000 })) // a1 → [2M, 2.5M], all borrowed
    ok(actor.dispatch('update_transition', { transition: tid, duration_us: 500_000 })) // returns 0.5M: all a1 holds
    const p = actor.snapshot()
    expect(spans(p, vRoll)).toEqual([[v1, 2_000_000, 2_500_000], [v2, 2_000_000, 4_000_000]])
    expect(spans(p, aRoll)).toEqual([[a2, 2_000_000, 4_000_000]])
    expect(root(p).transitions).toMatchObject([{ id: tid, from_layer: v1, duration_us: 500_000, extended_us: 500_000 }])
    expect(logged).toEqual([])
  })
})

describe('link siblings follow the incoming layer', () => {
  /** twoAdjacent + an audio sibling linked with a2, placed two frames after a2's
   *  start and reading a slipped source window, so a follow that moved it by
   *  anything but a2's whole frames, or touched its source, shows. */
  const fr = (i: number) => timeUsAtFrame(i, 30, 1)
  const SLIPPED_SRC = { src_in_us: 500, src_out_us: 2_000_500 }
  function withOffsetSibling() {
    const base = twoAdjacent()
    addMedia(base.p, 'm', 'Audio', 10_000_000)
    const aud = applyAddLayer(base.p, base.gen, root(base.p).tracks[1].id, audioParams('m', SLIPPED_SRC.src_in_us, SLIPPED_SRC.src_out_us), fr(62), fr(122))
    root(base.p).links.push({ id: 'g', members: [base.a2, aud].sort() })
    return { ...base, aud }
  }
  const offsetOf = (p: Project, aud: string, a2: string) => layerOf(p, aud).t_start_us - layerOf(p, a2).t_start_us
  const expectFollowed = (p: Project, aud: string, a2: string, a2Frame: number) => {
    expect(layerOf(p, a2).t_start_us).toBe(fr(a2Frame))
    expect([layerOf(p, aud).t_start_us, layerOf(p, aud).t_end_us]).toEqual([fr(a2Frame + 2), fr(a2Frame + 62)])
    expect(offsetOf(p, aud, a2)).toBe(fr(a2Frame + 2) - fr(a2Frame))
    expect(layerOf(p, aud).params).toMatchObject(SLIPPED_SRC)
  }

  it('overlap add: siblings shift by the same whole frames, their source untouched', () => {
    const { p, gen, a1, a2, aud } = withOffsetSibling()
    const { bounces } = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)
    expect(bounces).toEqual([]) // nothing occupies the sibling's shifted span
    expectFollowed(p, aud, a2, 30)
  })
  it('update: siblings shift by the same whole frames, their source untouched', () => {
    const { p, gen, a1, a2, aud } = withOffsetSibling()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 1_500_000 }) // growth → B moves left 500k
    expectFollowed(p, aud, a2, 45)
  })
  it('remove: siblings follow the restore move by the same whole frames', () => {
    const { p, gen, a1, a2, aud } = withOffsetSibling()
    const tid = addT(p, gen, a1, a2, 1_000_000, 'extend')
    applyUpdateTransition(p, tid, { duration_us: 1_500_000 }) // B at 1.5M
    applyRemoveTransition(p, tid, gen) // e = 1M, m = 500k → B back to 2M
    expect(layerOf(p, a2).t_start_us).toBe(layerOf(p, a1).t_end_us) // adjacency exact
    expectFollowed(p, aud, a2, 60)
  })
})

describe('overlap add: sibling lane bounce', () => {
  /** twoAdjacent + an audio sibling of a2 on @B at [2M,4M] + a NON-moving audio
   *  blocker on the same lane at [1M,2M] — the sibling's 1M leftward shift lands
   *  it on [1M,3M], over the blocker. */
  function withBlockedSibling() {
    const base = twoAdjacent()
    addMedia(base.p, 'm', 'Audio', 10_000_000)
    const blocker = applyAddLayer(base.p, base.gen, root(base.p).tracks[1].id, audioParams('m', 0, 1_000_000), 1_000_000, 2_000_000) // #7
    const aud = applyAddLayer(base.p, base.gen, root(base.p).tracks[1].id, audioParams('m', 0, 2_000_000), 2_000_000, 4_000_000) // #8
    root(base.p).links.push({ id: 'g', members: [base.a2, aud].sort() })
    return { ...base, blocker, aud }
  }

  it('a shifted sibling colliding on its lane bounces to an existing free overlay lane (spawned: false)', () => {
    const { p, gen, a1, a2, blocker, aud } = withBlockedSibling()
    const freeLane = applyAddTrack(p, gen, null) // #8 — role-less, empty
    const { bounces } = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE) // #9
    expect(bounces).toEqual([{ layer: aud, from_track: root(p).tracks[1].id, to_track: freeLane, spawned: false }])
    expect(root(p).tracks.find((t) => t.id === freeLane)!.layers.map((l) => l.id)).toEqual([aud])
    expect([layerOf(p, aud).t_start_us, layerOf(p, aud).t_end_us]).toEqual([1_000_000, 3_000_000]) // shifted span kept
    expect([layerOf(p, blocker).t_start_us, layerOf(p, blocker).t_end_us]).toEqual([1_000_000, 2_000_000]) // untouched
    expect(root(p).tracks[1].layers.map((l) => l.id)).toEqual([blocker]) // vacated lane keeps its blocker
  })

  it('no free lane → the bounce SPAWNS one (spawned: true); reserved lanes are never candidates', () => {
    const { p, gen, a1, a2, aud } = withBlockedSibling() // only the reserved A/B rolls exist
    const trackCountBefore = root(p).tracks.length
    const { bounces } = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)
    expect(bounces).toHaveLength(1)
    expect(bounces[0]).toMatchObject({ layer: aud, from_track: root(p).tracks[1].id, spawned: true })
    expect(root(p).tracks.length).toBe(trackCountBefore + 1)
    const spawnedTrack = root(p).tracks.find((t) => t.id === bounces[0].to_track)!
    expect([spawnedTrack.role, spawnedTrack.transient]).toEqual([null, true])
    expect(spawnedTrack.layers.map((l) => l.id)).toEqual([aud])
  })

  it('a LOCKED free lane is never a bounce candidate — the bounce spawns instead of landing on it', () => {
    const { p, gen, a1, a2, aud } = withBlockedSibling()
    const lockedLane = applyAddTrack(p, gen, null) // #8 — free but locked
    root(p).tracks.find((t) => t.id === lockedLane)!.locked = true
    const { bounces } = applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE)
    expect(bounces).toHaveLength(1)
    expect(bounces[0]).toMatchObject({ layer: aud, spawned: true })
    expect(bounces[0].to_track).not.toBe(lockedLane)
    expect(root(p).tracks.find((t) => t.id === lockedLane)!.layers).toEqual([]) // locked lane received nothing
  })

  it("the incoming layer B itself never bounces — its own-lane overlap with A is the transition's authorized window", () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    addT(p, gen, a1, a2, 1_000_000)
    // B stayed on its track over A's tail — the window, not a collision.
    expect(root(p).tracks[0].layers.map((l) => l.id)).toEqual([a1, a2])
  })
})

describe('applyRemoveTransition restore-collision pre-check', () => {
  it("the incoming layer's destination is occupied → TransitionRestoreCollision, NOTHING mutated", () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a1).t_end_us = 3_000_000 // pre-overlap → e = 0, restore moves B right by 1M
    const tid = addT(p, gen, a1, a2, 1_000_000)
    // The user filled the space B must move back through: D sits at [4M, 4.5M].
    applyAddLayer(p, gen, root(p).tracks[0].id, color(), 4_000_000, 4_500_000)
    expect(expectCmdErr(() => applyRemoveTransition(p, tid, gen)))
      .toEqual({ error: 'TransitionRestoreCollision', layer: a2 })
    // Whole operation refused: the transition survives and no geometry moved.
    expect(root(p).transitions.map((t) => t.id)).toEqual([tid])
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([3_000_000, 2_000_000])
  })
  it("a link SIBLING's destination is occupied → TransitionRestoreCollision naming the sibling", () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    layerOf(p, a1).t_end_us = 3_000_000 // e = 0, m = 1M
    const tid = addT(p, gen, a1, a2, 1_000_000)
    addMedia(p, 'm', 'Audio', 10_000_000)
    const aud = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2_000_000), 2_000_000, 4_000_000)
    const blocker = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 500_000), 4_500_000, 5_000_000)
    root(p).links.push({ id: 'g', members: [a2, aud].sort() })
    expect(expectCmdErr(() => applyRemoveTransition(p, tid, gen)))
      .toEqual({ error: 'TransitionRestoreCollision', layer: aud })
    expect(root(p).transitions.map((t) => t.id)).toEqual([tid])
    expect([layerOf(p, aud).t_start_us, layerOf(p, blocker).t_start_us]).toEqual([2_000_000, 4_500_000])
  })
})

/** An actor over color layers on @A at `layout`, logging into `logged`. */
function actorWith(layout: Array<[number, number]>, fps?: { num: number; den: number }) {
  const idGen = seededGen()
  const initial = blankProject(idGen, 'tr')
  if (fps) root(initial).fps = fps
  const logged: ActorLogEntry[] = []
  const actor = createActor({ initial, idGen, clock: () => '<TS>', emitLog: (e) => logged.push(e) })
  const track = root(initial).tracks[0].id
  const ids = layout.map(([s, e]) => {
    const r = actor.dispatch('add_layer', { track, kind: 'color', t_start_us: s, t_end_us: e })
    if (!r.ok) throw new Error('seed add_layer failed')
    return r.value as string
  })
  return { actor, logged, track, ids }
}

// ── Commit-level behavior of the B-move: validate backstop + chained carry ────
// The mutation deliberately does NOT clamp or bounce a colliding/negative
// B-move (only remove pre-checks, with its own structured error); commit's
// validate refuses it atomically, and a chained transition B→C rides B's move.
describe('update_transition through the actor: backstop + chained carry', () => {
  it("a chained transition B→C rides B's move: C moves with B and B→C survives the commit", () => {
    const { actor, logged, ids: [a, b, c] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000], [4_000_000, 6_000_000]])
    // Extend placement keeps all three layers in place, so the chain can be
    // authored at both cuts before the update moves B.
    const t1 = (actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000, placement: 'extend' }) as { ok: true; value: string }).value // a → 3M
    const t2 = (actor.dispatch('add_transition', { from: b, to: c, duration_us: 1_000_000, placement: 'extend' }) as { ok: true; value: string }).value // b → 5M
    const before = actor.snapshot()
    // Growing t1 moves B left by 1M, B [2M,5M] → [1M,4M], and C with it,
    // [4M,6M] → [3M,5M], so t2 keeps its 1M overlap.
    expect(actor.dispatch('update_transition', { transition: t1, duration_us: 2_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions.map((t) => t.id).sort()).toEqual([t1, t2].sort())
    expect(spans(actor.snapshot())).toEqual([[0, 3_000_000], [1_000_000, 4_000_000], [3_000_000, 5_000_000]])
    expect(logged).toEqual([])
    // One undo restores the duration edit and C's place.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
  })

  it("B's move onto an unrelated layer is refused ATOMICALLY by validate (LayerOverlap) — no clamp, no bounce", () => {
    // The default overlap add is already pure placement (e = 0, B at [1M, 3M]),
    // so shrinking moves B RIGHT, into D. Note D also blocks B's lane —
    // reconcile drops nothing here because t1's own overlap stays consistent;
    // the refusal is the overlap rule. (B is the moving layer itself, not a
    // link sibling, so the update path never bounces it — D2's bounce is for
    // siblings on OTHER lanes during the add.)
    const { actor, ids: [a, b] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000]])
    const t1 = (actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000 }) as { ok: true; value: string }).value
    // D fills the space to B's right.
    expect(actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0].id, kind: 'color', t_start_us: 3_000_000, t_end_us: 4_000_000 }).ok).toBe(true)
    const before = actor.snapshot()
    const r = actor.dispatch('update_transition', { transition: t1, duration_us: 500_000 }) // e = 0 → B moves right 500k, into D
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.error).toBe('ValidationFailed')
      expect((r.error as { error: 'ValidationFailed'; detail: { rule: string } }).detail.rule).toBe('LayerOverlap')
    }
    expect(actor.snapshot()).toBe(before) // atomic: the partial A/B geometry never landed
  })

  it("a link sibling pushed across t = 0 by B's leftward move is refused ATOMICALLY (NegativeLayerStart)", () => {
    const { actor, ids: [a, b] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000]])
    // Audio sibling near the origin on the B-roll, linked with B. The add is
    // pinned to 'extend' so nothing moves at add time — the update's growth is
    // what pushes the set left (the ADD-time zero-cross has its own pre-mint
    // refusal, covered in the overlap-placement refusal suite above).
    expect(actor.dispatch('add_media', { id: 'm-aud', kind: 'Audio', duration_us: 10_000_000, with_audio: true }).ok).toBe(true)
    const aud = (actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[1].id, kind: 'audio', media: 'm-aud', src_in_us: 0, src_out_us: 1_000_000, t_start_us: 300_000, t_end_us: 1_300_000 }) as { ok: true; value: string }).value
    expect(actor.dispatch('links_create', { layers: [b, aud], label: null, reassign: false }).ok).toBe(true)
    const t1 = (actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000, placement: 'extend' }) as { ok: true; value: string }).value
    const before = actor.snapshot()
    // Growth moves B (and the sibling) left by 500k → sibling start −200k.
    const r = actor.dispatch('update_transition', { transition: t1, duration_us: 1_500_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.error).toBe('ValidationFailed')
      expect((r.error as { error: 'ValidationFailed'; detail: { rule: string; layer: string } }).detail).toMatchObject({ rule: 'NegativeLayerStart', layer: aud })
    }
    expect(actor.snapshot()).toBe(before)
  })

  it('an overlap add whose sibling bounces emits ONE TransitionPlacementBounce status row and still returns the transition id', () => {
    const { actor, logged, ids: [a, b] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000]])
    const bRoll = root(actor.snapshot()).tracks[1].id
    expect(actor.dispatch('add_media', { id: 'm-aud', kind: 'Audio', duration_us: 10_000_000, with_audio: true }).ok).toBe(true)
    // Sibling of B at [2M,4M] on the B-roll audio lane; a non-moving blocker at [1M,2M].
    const blocker = (actor.dispatch('add_layer', { track: bRoll, kind: 'audio', media: 'm-aud', src_in_us: 0, src_out_us: 1_000_000, t_start_us: 1_000_000, t_end_us: 2_000_000 }) as { ok: true; value: string }).value
    const aud = (actor.dispatch('add_layer', { track: bRoll, kind: 'audio', media: 'm-aud', src_in_us: 0, src_out_us: 2_000_000, t_start_us: 2_000_000, t_end_us: 4_000_000 }) as { ok: true; value: string }).value
    expect(actor.dispatch('links_create', { layers: [b, aud], label: null, reassign: false }).ok).toBe(true)
    const r = actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000 })
    expect(r.ok).toBe(true)
    const tid = (r as { ok: true; value: string }).value // wire shape unchanged: the value IS the id
    expect(root(actor.snapshot()).transitions.map((t) => t.id)).toEqual([tid])
    // The bounce reached the LogBus seam — same emitLog row pattern as reconcile drops.
    expect(logged).toHaveLength(1)
    expect(logged[0].level).toBe('info')
    expect(logged[0].category).toEqual({ kind: 'Project' })
    expect(logged[0].message).toContain(aud)
    expect(logged[0].details).toMatchObject({ kind: 'TransitionPlacementBounce', layer: aud, from_track: bRoll, spawned: true })
    // And the bounce itself landed: aud on the spawned lane, blocker untouched.
    const spawnedId = (logged[0].details as { to_track: string }).to_track
    const spawned = root(actor.snapshot()).tracks.find((t) => t.id === spawnedId)!
    expect(spawned.layers.map((l) => l.id)).toEqual([aud])
    expect(root(actor.snapshot()).tracks.find((t) => t.id === bRoll)!.layers.map((l) => l.id)).toEqual([blocker])
    // ONE undo restores the whole placement — shift, bounce, spawned lane and all.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).transitions).toEqual([])
    expect(root(actor.snapshot()).tracks.some((t) => t.id === spawnedId)).toBe(false)
    expect(root(actor.snapshot()).tracks.find((t) => t.id === bRoll)!.layers.map((l) => l.id)).toEqual([blocker, aud])
  })

  it('an overlap add refused for a shared link burns NO op_id and surfaces the structured error through dispatch', () => {
    const { actor, ids: [a, b] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000]])
    expect(actor.dispatch('links_create', { layers: [a, b], label: null, reassign: false }).ok).toBe(true)
    const before = actor.snapshot()
    const historyBefore = actor.historyStatus().len
    const r = actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toEqual({ error: 'TransitionParticipantsShareLink', from: a, to: b })
    expect(actor.snapshot()).toBe(before)
    expect(actor.historyStatus().len).toBe(historyBefore)
  })

  it("dispatch rejects an unknown placement enum value pre-commit (InvalidArgument, field 'placement')", () => {
    const { actor, ids: [a, b] } = actorWith([[0, 2_000_000], [2_000_000, 4_000_000]])
    const r = actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000, placement: 'diagonal' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect([r.error.error, (r.error as { field?: string }).field]).toEqual(['InvalidArgument', 'placement'])
    expect(root(actor.snapshot()).transitions).toEqual([])
  })
})

describe('locked home lane refuses every transition op (TrackLocked)', () => {
  // Transitions are the one mutation family whose subject is not a layer, so
  // the move/trim/split lock convention lands as a whole-command gate — the
  // unlinked incoming layer included, which checkLinkLock alone would miss.
  it('add refuses under BOTH placements: no id burned, geometry untouched', () => {
    for (const placement of ['overlap', 'extend'] as const) {
      const { p, gen, a1, a2 } = twoAdjacent()
      root(p).tracks[0].locked = true
      expectCmd(() => applyAddTransition(p, gen, a1, a2, 1_000_000, CROSSFADE, placement), 'TrackLocked')
      expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us], placement).toEqual([2_000_000, 2_000_000])
      expect(root(p).transitions, placement).toEqual([])
      expect(applyAddLayer(p, gen, root(p).tracks[1].id, color(), 0, 1_000_000), placement)
        .toBe('00000000-0000-0000-0000-000000000007') // #8, not #8 → no burn
    }
  })
  it('update refuses the WHOLE patch — a kind-only change is no exception (locked means untouchable)', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000) // #7, added while unlocked
    root(p).tracks[0].locked = true
    expectCmd(() => applyUpdateTransition(p, tid, { duration_us: 1_500_000 }), 'TrackLocked')
    expectCmd(() => applyUpdateTransition(p, tid, { kind: { kind: 'Wipe', direction: 'left' } }), 'TrackLocked')
    expect(root(p).transitions[0].kind).toEqual(CROSSFADE)
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 1_000_000])
  })
  it('remove refuses too — unlocking first is the road back, matching every other edit on the lane', () => {
    const { p, gen, a1, a2 } = twoAdjacent()
    const tid = addT(p, gen, a1, a2, 1_000_000)
    root(p).tracks[0].locked = true
    expectCmd(() => applyRemoveTransition(p, tid, gen), 'TrackLocked')
    expect(root(p).transitions.map((t) => t.id)).toEqual([tid])
    expect([layerOf(p, a1).t_end_us, layerOf(p, a2).t_start_us]).toEqual([2_000_000, 1_000_000])
  })
})

// Commit refuses any change to a transition of a locked clip, so each op
// refuses a locked participant itself, before it writes or mints an id, on
// every path, whether or not that participant would move or has a link.
describe('a locked participant refuses every transition op up front (LayerLocked)', () => {
  for (const side of ['outgoing', 'incoming'] as const) {
    const lockedOf = (a: string, b: string) => (side === 'outgoing' ? a : b)

    it(`add, ${side} clip locked: overlap and extend placement, and a pair already overlapped`, () => {
      const { p, gen, spent, ids: [a, b] } = lane([[0, 2 * M], [2 * M, 4 * M]])
      const locked = lockedOf(a, b)
      layerOf(p, locked).locked = true
      for (const placement of ['overlap', 'extend'] as const)
        expect(refusedCleanly(p, spent, () => addT(p, gen, a, b, M, placement))).toEqual({ error: 'LayerLocked', layer: locked })
      layerOf(p, b).t_start_us = M
      expect(refusedCleanly(p, spent, () => addT(p, gen, a, b, M))).toEqual({ error: 'LayerLocked', layer: locked })
    })

    it(`update, ${side} clip locked: moving the incoming clip, keeping it in place, and a kind-only patch`, () => {
      const { p, gen, ids: [a, b] } = lane([[0, 2 * M], [2 * M, 4 * M]])
      const tid = addT(p, gen, a, b, M) // b → [1M, 3M]
      const locked = lockedOf(a, b)
      layerOf(p, locked).locked = true
      const before = structuredClone(p)
      for (const patch of [
        { duration_us: 1_500_000 },
        { duration_us: 1_500_000, extended_us: 500_000 }, // a's end grows to 2.5M, b stays at 1M
        { kind: { kind: 'Wipe' as const, direction: 'left' as const } },
      ]) expect(expectCmdErr(() => applyUpdateTransition(p, tid, patch))).toEqual({ error: 'LayerLocked', layer: locked })
      expect(p).toEqual(before)
    })

    it(`remove, ${side} clip locked: one that moves the incoming clip back and one that moves nothing`, () => {
      const { p, gen, ids: [a, b, c, d] } = lane([[0, 2 * M], [2 * M, 4 * M], [4 * M, 6 * M], [6 * M, 8 * M]])
      const placed = addT(p, gen, a, b, M) // removing it moves b back right
      const borrowed = addT(p, gen, c, d, M, 'extend') // removing it moves nothing
      layerOf(p, lockedOf(a, b)).locked = true
      layerOf(p, lockedOf(c, d)).locked = true
      const before = structuredClone(p)
      expect(expectCmdErr(() => applyRemoveTransition(p, placed, gen))).toEqual({ error: 'LayerLocked', layer: lockedOf(a, b) })
      expect(expectCmdErr(() => applyRemoveTransition(p, borrowed, gen))).toEqual({ error: 'LayerLocked', layer: lockedOf(c, d) })
      expect(p).toEqual(before)
    })
  }
})

describe('transitions inside a Group', () => {
  it('add / remove find the participants in their Group; the root is untouched', () => {
    const { p, idGen, groupId, innerId, innerTrackId } = groupedProject() // inner = [0, 1 s)
    const b = applyAddLayer(p, idGen, innerTrackId, color(), 1_000_000, 2_000_000)
    const rootBefore = structuredClone(root(p))
    const g = group(p, groupId)
    const bLayer = () => g.tracks[0].layers.find((l) => l.id === b)!
    const id = addT(p, idGen, innerId, b, 200_000) // 6 frames: B moves left onto the overlap
    expect(g.transitions.map((t) => t.id)).toEqual([id])
    expect(bLayer().t_start_us).toBe(800_000)
    expect(g.duration_us).toBe(1_800_000)
    applyRemoveTransition(p, id, idGen)
    expect(g.transitions).toEqual([])
    expect(bLayer().t_start_us).toBe(1_000_000)
    expect(root(p)).toEqual(rootBefore)
  })
})

/** Color lane from `spans`, with a counting id generator. */
function lane(spans: Array<[number, number]>, fps?: { num: number; den: number }) {
  const inner = seededGen()
  let n = 0
  const gen: IdGen = () => { n += 1; return inner() }
  const p = blankProject(gen, 't')
  if (fps) root(p).fps = fps
  const ids = spans.map(([s, e]) => applyAddLayer(p, gen, root(p).tracks[0].id, color(), s, e))
  return { p, gen, spent: () => n, ids }
}
const spans = (p: Project) => root(p).tracks[0].layers.map((l) => [l.t_start_us, l.t_end_us])
const outOfRange = (duration: number) => ({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration } })

// A clip with a transition on one edge has only its length less that window to
// give a second one on its other edge: past it, the clip beyond the old window
// would cross the new partner with nothing between them. Refused before any id.
describe('a new window stops at the window a participant already plays (pre-id-mint)', () => {
  it("overlap placement: the incoming clip may move into the outgoing clip only as far as the outgoing clip's own incoming window", () => {
    const { p, gen, spent, ids: [a, m, c] } = lane([[0, 2_000_000], [2_000_000, 3_500_000], [3_500_000, 5_500_000]])
    addT(p, gen, a, m, 1_000_000) // m → [1M, 2.5M]; a's window over m is [1M, 2M]
    layerOf(p, c).t_start_us = 2_500_000; layerOf(p, c).t_end_us = 4_500_000 // c dragged up to m
    const before = structuredClone(p), ids = spent()
    // 1 s would land c at 1.5M, inside a.
    expect(expectCmdErr(() => applyAddTransition(p, gen, m, c, 1_000_000, CROSSFADE))).toEqual(outOfRange(1_000_000))
    expect(p).toEqual(before)
    expect(spent()).toBe(ids)
    // What m has left past a's window fits: c lands flush on a's end.
    addT(p, gen, m, c, 500_000)
    expect(spans(p)).toEqual([[0, 2_000_000], [1_000_000, 2_500_000], [2_000_000, 4_000_000]])
  })

  it('at 30000/1001 overlap placement grants the whole incoming clip, counted in frames, and refuses one frame more', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const { actor, ids: [a, b] } = actorWith([[0, fr(61)], [fr(61), fr(71)]], fps)
    // Ten frames measured back from the cut, where the window opens, are a
    // microsecond longer than b's ten frames measured where b stands.
    expect(fr(61) - fr(51)).toBeGreaterThan(fr(71) - fr(61))
    const before = actor.snapshot()
    expect(actor.dispatch('add_transition', { from: a, to: b, duration_us: fr(61) - fr(50) }))
      .toMatchObject({ ok: false, error: outOfRange(fr(61) - fr(50)) })
    expect(actor.snapshot()).toEqual(before)
    addVia(actor, a, b, fr(61) - fr(51))
    expect(spans(actor.snapshot())).toEqual([[0, fr(61)], [fr(51), fr(61)]])
  })

  it("extend placement: the borrowed tail may grow over the incoming clip only up to the incoming clip's own outgoing window", () => {
    const { p, gen, spent, ids: [a, m, c] } = lane([[0, 2_000_000], [2_000_000, 3_500_000], [3_500_000, 5_500_000]])
    addT(p, gen, m, c, 1_000_000) // c → [2.5M, 4.5M]; m's window over c is [2.5M, 3.5M]
    const before = structuredClone(p), ids = spent()
    // 1 s would run a's tail to 3M, into c.
    expect(expectCmdErr(() => applyAddTransition(p, gen, a, m, 1_000_000, CROSSFADE, 'extend'))).toEqual(outOfRange(1_000_000))
    expect(p).toEqual(before)
    expect(spent()).toBe(ids)
    addT(p, gen, a, m, 500_000, 'extend')
    expect(spans(p)).toEqual([[0, 2_500_000], [2_000_000, 3_500_000], [2_500_000, 4_500_000]])
  })

  it('extend placement: a tail longer than the whole incoming clip is refused before any id too', () => {
    const { p, gen, spent, ids: [a, m] } = lane([[0, 2_000_000], [2_000_000, 2_500_000]])
    const ids = spent()
    expect(expectCmdErr(() => applyAddTransition(p, gen, a, m, 1_000_000, CROSSFADE, 'extend'))).toEqual(outOfRange(1_000_000))
    expect(spent()).toBe(ids)
  })

  it("linked audio: the sound's tail stops at the incoming sound clip's own outgoing crossfade, even when the picture has room", () => {
    const { p, gen, spent, v1, v2, a1, a2, cut } = linkedCut() // cut = 2M, clips 2M long
    const a3 = applyAddLayer(p, gen, trackOf(p, a2), audioParams('m', 0, 2_000_000), 2 * cut, 2 * cut + 2_000_000)
    applyAddTransition(p, gen, a2, a3, 1_500_000, CROSSFADE) // a3 → [2.5M, 4.5M]; a2 has 0.5M left
    const before = structuredClone(p), ids = spent()
    expect(expectCmdErr(() => applyAddTransition(p, gen, v1, v2, 1_000_000, CROSSFADE, 'extend'))).toEqual(outOfRange(1_000_000))
    expect(p).toEqual(before)
    expect(spent()).toBe(ids)
    expect(audioTransitionOf(p, a1)).toBeUndefined()
  })
})

const M = 1_000_000
const threeClips: Array<[number, number]> = [[0, 2 * M], [2 * M, 4 * M], [4 * M, 6 * M]]
/** A transition command through the actor; a refusal fails the test with its error. */
function dispatchOk(actor: ActorHandle, channel: string, args: Record<string, unknown>): unknown {
  const r = actor.dispatch(channel, args)
  if (!r.ok) throw new Error(`${channel} refused: ${JSON.stringify(r.error)}`)
  return r.value
}
const addVia = (actor: ActorHandle, from: string, to: string, durationUs: number) =>
  dispatchOk(actor, 'add_transition', { from, to, duration_us: durationUs }) as string
const reconcileDrops = (logged: ActorLogEntry[]) => logged.filter((e) => e.details?.kind === 'TransitionReconcileDrop')
const transitionIds = (p: Project) => root(p).transitions.map((t) => t.id).sort()
const span = (p: Project, id: string) => [layerOf(p, id).t_start_us, layerOf(p, id).t_end_us]
/** VideoClips v[0] | v[1] | v[2] on @A, 2 s each, each linked to an Audio
 *  partner a[i] on @B with the same span; one 10 s media item. */
function linkedChain() {
  const inner = seededGen()
  let n = 0
  const gen: IdGen = () => { n += 1; return inner() }
  const p = blankProject(gen, 't')
  addMedia(p, 'm', 'Video', 10_000_000)
  const [va, au] = [root(p).tracks[0].id, root(p).tracks[1].id]
  const v = threeClips.map(([s, e]) => applyAddLayer(p, gen, va, videoParams('m', s, e), s, e))
  const a = threeClips.map(([s, e]) => applyAddLayer(p, gen, au, audioParams('m', s, e), s, e))
  root(p).links.push(...v.map((id, i) => ({ id: `l${i}`, members: [id, a[i]].sort() })))
  return { p, gen, spent: () => n, v, a }
}
function loggingActor(p: Project, gen: IdGen) {
  const logged: ActorLogEntry[] = []
  return { actor: createActor({ initial: p, idGen: gen, clock: () => '<TS>', emitLog: (e) => logged.push(e) }), logged }
}
/** `fn`'s refusal, with the project unchanged and no id spent. */
function refusedCleanly(p: Project, spent: () => number, fn: () => void): Record<string, unknown> {
  const before = structuredClone(p), ids = spent()
  const err = expectCmdErr(fn)
  expect(p).toEqual(before)
  expect(spent()).toBe(ids)
  return err
}
/** Color A | B | C (2 s each) after B→C 1 s and A→B `abUs`, with C's sound
 *  linked to it and unlinked music crossfading into that sound over 0.5 s:
 *  the crossfade enters the incoming clip's run from a layer that stays. */
function musicIntoRun(abUs: number) {
  const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
  addMedia(p, 'm', 'Audio', 10_000_000)
  const sound = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2 * M), 4 * M, 6 * M)
  root(p).links.push({ id: 'g', members: [c, sound].sort() })
  addT(p, gen, b, c, M)
  const ab = addT(p, gen, a, b, abUs)
  const soundStart = layerOf(p, sound).t_start_us
  const music = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2 * M), soundStart - 2 * M, soundStart)
  const fade = applyAddTransition(p, gen, music, sound, 500_000, CROSSFADE, 'extend').id
  return { p, gen, spent, a, b, c, sound, music, ab, fade }
}

// Overlap placement moves the incoming clip together with every clip its
// transitions and links join to it (ADR 0048): a transition it already plays
// out of travels with it instead of collapsing, and the vacated span stays a gap.
describe('overlap placement moves the incoming clip with what its transitions and links join to it', () => {
  it('adding A→B after B→C carries C with B: both transitions stay, and one undo reverts the add', () => {
    const { actor, logged, ids: [a, b, c] } = actorWith(threeClips)
    const bc = addVia(actor, b, c, M)
    const before = actor.snapshot()
    const ab = addVia(actor, a, b, M)
    expect(transitionIds(actor.snapshot())).toEqual([ab, bc].sort())
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, 2 * M], [M, 3 * M], [2 * M, 4 * M]])
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
  })

  it('the new window takes from the incoming clip only what its own outgoing window leaves', () => {
    const { actor, logged, ids: [a, b, c] } = actorWith(threeClips)
    addVia(actor, b, c, 1_500_000)
    addVia(actor, a, b, 500_000)
    expect(root(actor.snapshot()).transitions).toHaveLength(2)
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, 2 * M], [1_500_000, 3_500_000], [2 * M, 4 * M]])
  })

  it('a window past what the incoming clip has left is refused before any id', () => {
    const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, 1_500_000)
    // 1 s would land c at 1.5 s, inside a.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, a, b, M, CROSSFADE))).toEqual(outOfRange(M))
  })

  it('a chain moves whole: adding A→B carries C and D and keeps both transitions', () => {
    const { actor, logged, ids: [a, b, c, d] } = actorWith([...threeClips, [6 * M, 8 * M]])
    addVia(actor, c, d, M)
    addVia(actor, b, c, M)
    addVia(actor, a, b, M)
    expect(root(actor.snapshot()).transitions).toHaveLength(3)
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, 2 * M], [M, 3 * M], [2 * M, 4 * M], [3 * M, 5 * M]])
  })

  it('at 30000/1001 a carried transition takes the overlap it lands with', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    // One frame is 33 366 or 33 367 µs by position, so moving the pair by 11
    // frames changes the µs length of the same 20-frame overlap.
    expect(fr(109) - fr(89)).not.toBe(fr(120) - fr(100))
    const { actor, logged, ids: [a, b, c] } = actorWith([[0, fr(60)], [fr(60), fr(120)], [fr(120), fr(180)]], fps)
    const bc = addVia(actor, b, c, fr(20))
    addVia(actor, a, b, fr(11))
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, fr(60)], [fr(49), fr(109)], [fr(89), fr(149)]])
    expect(root(actor.snapshot()).transitions.find((t) => t.id === bc)).toMatchObject({ duration_us: fr(109) - fr(89), extended_us: 0 })
  })

  it('linked picture and sound: adding A→B keeps the picture transition and the audio crossfade the run carries', () => {
    const { p, gen, v, a } = linkedChain()
    applyAddTransition(p, gen, v[1], v[2], M, CROSSFADE) // with its audio crossfade a[1] → a[2]
    const carried = transitionIds(p)
    const { actor, logged } = loggingActor(p, gen)
    addVia(actor, v[0], v[1], M)
    const after = actor.snapshot()
    expect(transitionIds(after)).toEqual(expect.arrayContaining(carried))
    expect(root(after).transitions).toHaveLength(4) // plus A→B and its audio crossfade
    expect(reconcileDrops(logged)).toEqual([])
    expect([v[1], a[1], v[2], a[2]].map((id) => span(after, id))).toEqual([[M, 3 * M], [M, 3 * M], [2 * M, 4 * M], [2 * M, 4 * M]])
  })

  it("a sound crossfade that borrowed past the picture's leaves the sound clip the picture's room", () => {
    const { p, gen, v, a } = linkedChain()
    applyAddTransition(p, gen, v[1], v[2], 500_000, CROSSFADE) // v[2], a[2] → [3.5 s, 5.5 s]
    // The sound crossfade grows to 2 s by borrowing a[1]'s tail, so a[1] grows with it.
    applyUpdateTransition(p, audioTransitionOf(p, a[1])!.id, { duration_us: 2 * M, extended_us: 1_500_000 })
    const { actor, logged } = loggingActor(p, gen)
    addVia(actor, v[0], v[1], 1_500_000)
    expect(root(actor.snapshot()).transitions).toHaveLength(4)
    expect(reconcileDrops(logged)).toEqual([])
    expect(span(actor.snapshot(), a[2])).toEqual([2 * M, 4 * M]) // flush on a[0]'s end
  })

  it('a run that reaches the outgoing clip through a link is refused, naming the linked pair', () => {
    const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M)
    root(p).links.push({ id: 'g', members: [a, c].sort() })
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, a, b, M, CROSSFADE)))
      .toEqual({ error: 'TransitionParticipantsShareLink', from: a, to: c })
  })

  it('a run that reaches the outgoing clip through a transition into it is refused, naming the link that pulled that in', () => {
    const { p, gen, spent, ids: [q, a, b, c] } = lane([[0, 2 * M], [2 * M, 4 * M], [4 * M, 6 * M], [6 * M, 8 * M]])
    addT(p, gen, q, a, M, 'extend') // q's tail runs over a to 3 s
    addT(p, gen, b, c, M)
    root(p).links.push({ id: 'g', members: [q, c].sort() })
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, a, b, M, CROSSFADE)))
      .toEqual({ error: 'TransitionParticipantsShareLink', from: q, to: c })
  })

  it('a locked run member refuses the add, whatever joined it to the incoming clip', () => {
    const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M) // c → [3 s, 5 s]
    addMedia(p, 'm', 'Audio', 10_000_000)
    const sound = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2 * M), 3 * M, 5 * M)
    root(p).links.push({ id: 'g', members: [c, sound].sort() })
    const add = () => applyAddTransition(p, gen, a, b, M, CROSSFADE)
    root(p).tracks[1].locked = true
    expect(refusedCleanly(p, spent, add)).toEqual({ error: 'TrackLocked', track: root(p).tracks[1].id })
    root(p).tracks[1].locked = false
    layerOf(p, sound).locked = true
    expect(refusedCleanly(p, spent, add)).toEqual({ error: 'LinkLockedMember', link: 'g', locked_layer: sound, touched: c })
    layerOf(p, sound).locked = false
    layerOf(p, c).locked = true
    expect(refusedCleanly(p, spent, add)).toEqual({ error: 'LayerLocked', layer: c })
  })

  it('a run member holding a transition cannot change lanes, so landing on another clip refuses', () => {
    const { p, gen, spent, v, a } = linkedChain()
    applyAddTransition(p, gen, v[1], v[2], M, CROSSFADE) // with a[1] → a[2]
    // Without the linked crossfade a[1] lands over a[0], and it holds a crossfade, so it cannot bounce.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, v[0], v[1], M, CROSSFADE, 'overlap', 'none'))).toEqual({
      error: 'ValidationFailed',
      detail: { rule: 'LayerOverlap', track: root(p).tracks[1].id, a: a[0], a_start: 0, a_end: 2 * M, b: a[1], b_start: M, b_end: 3 * M },
    })
  })

  it('the sound already crossfading at the cut is carried: it stays on its lanes and grows by the picture window', () => {
    const { p, gen, v1, v2, a1, a2 } = linkedCut()
    const fade = applyAddTransition(p, gen, a1, a2, 500_000, CROSSFADE, 'extend').id // a1's tail runs over a2 to 2.5 s
    const lanes = [v1, v2, a1, a2].map((id) => trackOf(p, id))
    const { actor, logged } = loggingActor(p, gen)
    const before = actor.snapshot()
    const id = addVia(actor, v1, v2, M)
    const after = actor.snapshot()
    expect(transitionIds(after)).toEqual([fade, id].sort())
    expect(root(after).transitions.find((t) => t.id === fade)).toMatchObject({ from_layer: a1, to_layer: a2, duration_us: 500_000 + M, extended_us: 500_000 })
    expect([v1, v2, a1, a2].map((l) => span(after, l))).toEqual([[0, 2 * M], [M, 3 * M], [0, 2_500_000], [M, 3 * M]])
    expect([v1, v2, a1, a2].map((l) => trackOf(after, l))).toEqual(lanes)
    expect(logged.filter((e) => e.details?.kind === 'TransitionPlacementBounce')).toEqual([])
    expect(reconcileDrops(logged)).toEqual([])
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
  })

  it("audio: 'none' carries the sound crossfade too: the incoming sound moves with its picture either way", () => {
    const { p, gen, v1, v2, a1, a2 } = linkedCut()
    const fade = applyAddTransition(p, gen, a1, a2, 500_000, CROSSFADE, 'extend').id
    const { actor, logged } = loggingActor(p, gen)
    const id = dispatchOk(actor, 'add_transition', { from: v1, to: v2, duration_us: M, audio: 'none' }) as string
    const after = actor.snapshot()
    expect(transitionIds(after)).toEqual([fade, id].sort())
    expect(root(after).transitions.find((t) => t.id === fade)).toMatchObject({ duration_us: 500_000 + M, extended_us: 500_000 })
    expect(trackOf(after, a2)).toBe(trackOf(p, a2))
    expect(reconcileDrops(logged)).toEqual([])
  })

  it('at 30000/1001 the carried sound crossfade may take the whole incoming sound clip, counted in frames', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const { p, gen, v1, v2, a1, a2 } = linkedCut(fps, 61) // a2 is [61, 122]
    const fade = applyAddTransition(p, gen, a1, a2, fr(112) - fr(61), CROSSFADE, 'extend').id // a1 ends on 112
    // 10 frames move a2 to [51, 112], the crossfade then covers all 61 of its
    // frames, and that clip is a microsecond longer there than where it stands.
    expect(fr(112) - fr(51)).not.toBe(fr(122) - fr(61))
    const { actor, logged } = loggingActor(p, gen)
    addVia(actor, v1, v2, fr(61) - fr(51))
    const after = actor.snapshot()
    expect(reconcileDrops(logged)).toEqual([])
    expect(span(after, a2)).toEqual([fr(51), fr(112)])
    expect(root(after).transitions.find((t) => t.id === fade)).toMatchObject({ duration_us: fr(112) - fr(51), extended_us: fr(112) - fr(61) })
  })

  it('a sound crossfade the picture window would grow past its sound clip refuses up front, naming it', () => {
    const { p, gen, spent, v1, v2, a1, a2 } = linkedCut() // a2 is 2 s long
    const fade = applyAddTransition(p, gen, a1, a2, 1_500_000, CROSSFADE, 'extend').id // a1's tail runs to 3.5 s
    // 1 s would need a 2.5 s crossfade over a 2 s clip.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, v1, v2, M, CROSSFADE))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: fade, duration: 2_500_000, requested: M },
    })
    // `requested` echoes the duration as asked, before it rounds to frames.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, v1, v2, M + 1, CROSSFADE))).toMatchObject({ detail: { requested: M + 1 } })
    // At 30000/1001 one frame past the whole clip refuses too.
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const f = linkedCut(fps, 61)
    const fadeF = applyAddTransition(f.p, f.gen, f.a1, f.a2, fr(112) - fr(61), CROSSFADE, 'extend').id
    expect(refusedCleanly(f.p, f.spent, () => applyAddTransition(f.p, f.gen, f.v1, f.v2, fr(61) - fr(50), CROSSFADE))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: fadeF, duration: fr(112) - fr(50), requested: fr(61) - fr(50) },
    })
  })

  it('a carried sound crossfade stops at the crossfade its outgoing sound clip already plays in', () => {
    const { p, gen, spent, v, a } = linkedChain()
    applyAddTransition(p, gen, a[0], a[1], M, CROSSFADE, 'extend') // a[0] → [0, 3 s]
    const fade = applyAddTransition(p, gen, a[1], a[2], 500_000, CROSSFADE, 'extend').id // a[1] → [2 s, 4.5 s]
    // a[1] has 1.5 s beside its incoming crossfade; 1.5 s more would need 2 s.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, v[1], v[2], 1_500_000, CROSSFADE))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: fade, duration: 2 * M, requested: 1_500_000 },
    })
    const { actor, logged } = loggingActor(p, gen)
    addVia(actor, v[1], v[2], M)
    expect(reconcileDrops(logged)).toEqual([])
    expect(span(actor.snapshot(), a[2])).toEqual([3 * M, 5 * M]) // flush on a[0]'s end
    expect(root(actor.snapshot()).transitions.find((t) => t.id === fade)).toMatchObject({ duration_us: 1_500_000, extended_us: 500_000 })
  })

  describe('the timeline offers a cut for a duration exactly when the add accepts it', () => {
    /** Whether the timeline's cut gate, reading the summary the renderer gets,
     *  offers `v1` | `v2` for `durUs`, and whether the add of that duration commits. */
    const gateAndAdd = (p: Project, gen: IdGen, v1: string, v2: string, durUs: number) => {
      const { actor } = loggingActor(structuredClone(p), gen)
      const comp = buildProjectSummary(p, actor.historyStatus(), () => ({ source: 'present', quick_proxy: true, full_proxy: true, conform: true })).compositions[p.root_id]
      // What IPC hands the renderer, read through its own (narrower) types.
      const cut = findNearestCut(comp as unknown as CutGateComposition, 0, durUs)
      return { offered: cut?.fromLayerId === v1 && cut.toLayerId === v2, accepted: actor.dispatch('add_transition', { from: v1, to: v2, duration_us: durUs }).ok }
    }
    /** The gate and the add agree one frame either side of `boundFrames`, the
     *  longest window the add takes, which it does take and no further. */
    const expectAgreementAround = (p: Project, gen: IdGen, v1: string, v2: string, fps: { num: number; den: number }, boundFrames: number) => {
      const rows = [boundFrames - 1, boundFrames, boundFrames + 1].map((frames) => ({ frames, ...gateAndAdd(p, gen, v1, v2, timeUsAtFrame(frames, fps.num, fps.den)) }))
      expect(rows.map((r) => r.accepted)).toEqual([true, true, false])
      expect(rows.map((r) => r.offered)).toEqual(rows.map((r) => r.accepted))
    }

    it('with the sound crossfade at the cut the add would carry, the gate reads its room', () => {
      const { p, gen, v1, v2, a1, a2 } = linkedCut()
      applyAddTransition(p, gen, a1, a2, 1_500_000, CROSSFADE, 'extend') // a1 → [0, 3.5 s]
      // a2 is 60 frames long and the crossfade already takes 45 of them.
      expectAgreementAround(p, gen, v1, v2, { num: 30, den: 1 }, 15)
    })

    it('at 30000/1001 the gate counts both rooms in frames, as the add does', () => {
      const fps = { num: 30_000, den: 1001 }
      const plain = linkedCut(fps, 61) // v2 is [61, 122], a microsecond shorter than v1
      expectAgreementAround(plain.p, plain.gen, plain.v1, plain.v2, fps, 61)
      const f = linkedCut(fps, 61)
      applyAddTransition(f.p, f.gen, f.a1, f.a2, timeUsAtFrame(112, fps.num, fps.den) - timeUsAtFrame(61, fps.num, fps.den), CROSSFADE, 'extend') // a1 ends on 112
      expectAgreementAround(f.p, f.gen, f.v1, f.v2, fps, 10)
    })
  })

  it("a crossfade into a run member from outside the run refuses: unlinked music fading into the next clip's sound", () => {
    const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
    addMedia(p, 'm', 'Audio', 10_000_000)
    const sound = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2 * M), 4 * M, 6 * M)
    root(p).links.push({ id: 'g', members: [c, sound].sort() })
    addT(p, gen, b, c, M) // c and its sound → [3 s, 5 s]
    const music = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 2 * M), M, 3 * M)
    const fade = applyAddTransition(p, gen, music, sound, 500_000, CROSSFADE, 'extend').id // music's tail runs to 3.5 s
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, a, b, M, CROSSFADE))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationMismatch', transition: fade, duration: 500_000, overlap: 1_500_000 },
    })
  })

  it('a crossfade into a run member from outside the run refuses even when the member would land clear of its partner', () => {
    const { p, gen, spent, ids: [a, b, c] } = lane(threeClips)
    addMedia(p, 'm', 'Audio', 10_000_000)
    const sound = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 500_000), 4 * M, 4_500_000)
    root(p).links.push({ id: 'g', members: [c, sound].sort() })
    addT(p, gen, b, c, M) // c → [3 s, 5 s], its sound → [3 s, 3.5 s]
    const music = applyAddLayer(p, gen, root(p).tracks[1].id, audioParams('m', 0, 500_000), 2_500_000, 3 * M)
    const fade = applyAddTransition(p, gen, music, sound, 200_000, CROSSFADE, 'extend').id // music → [2.5 s, 2.7 s]
    // 1 s lands the sound at [2 s, 2.5 s], wholly before the music.
    expect(refusedCleanly(p, spent, () => applyAddTransition(p, gen, a, b, M, CROSSFADE))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationMismatch', transition: fade, duration: 200_000, overlap: 0 },
    })
  })
})

// An update that moves the window's left edge moves the incoming clip with its
// run, as the add does (ADR 0048).
describe('update_transition moves the incoming clip with what its transitions and links join to it', () => {
  it('shrinking A→B moves B and C back right together, and B→C stays', () => {
    const { actor, logged, ids: [a, b, c] } = actorWith(threeClips)
    addVia(actor, b, c, M)
    const ab = addVia(actor, a, b, M)
    dispatchOk(actor, 'update_transition', { transition: ab, duration_us: 500_000 })
    expect(root(actor.snapshot()).transitions).toHaveLength(2)
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, 2 * M], [1_500_000, 3_500_000], [2_500_000, 4_500_000]])
  })

  it("growing past what B's own outgoing window leaves is refused before anything moves", () => {
    const { p, gen, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M)
    const ab = addT(p, gen, a, b, 500_000)
    const before = structuredClone(p)
    // B has 1 s left beside B→C; 1.5 s would land C inside A.
    expect(expectCmdErr(() => applyUpdateTransition(p, ab, { duration_us: 1_500_000 })))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: ab, duration: 1_500_000 } })
    expect(p).toEqual(before)
  })

  it('at 30000/1001 a carried transition takes the overlap it lands with', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    // Growing A→B from 10 to 20 frames moves the pair 10 frames, which changes
    // the µs length of the same 20-frame B→C overlap.
    expect(fr(100) - fr(80)).not.toBe(fr(110) - fr(90))
    const { actor, logged, ids: [a, b, c] } = actorWith([[0, fr(60)], [fr(60), fr(120)], [fr(120), fr(180)]], fps)
    const bc = addVia(actor, b, c, fr(20))
    const ab = addVia(actor, a, b, fr(10))
    dispatchOk(actor, 'update_transition', { transition: ab, duration_us: fr(20) })
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, fr(60)], [fr(40), fr(100)], [fr(80), fr(140)]])
    expect(root(actor.snapshot()).transitions.find((t) => t.id === bc)).toMatchObject({ duration_us: fr(100) - fr(80), extended_us: 0 })
  })

  it("growing past what A's own incoming window leaves is refused before anything moves", () => {
    const { p, gen, ids: [x, a, b] } = lane(threeClips)
    const ab = addT(p, gen, a, b, 500_000)
    addT(p, gen, x, a, M) // a → [1 s, 3 s]: 1 s of a is free of x→A
    const before = structuredClone(p)
    // 1.5 s would land b inside x.
    expect(expectCmdErr(() => applyUpdateTransition(p, ab, { duration_us: 1_500_000 })))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: ab, duration: 1_500_000 } })
    expect(p).toEqual(before)
  })

  it('at 30000/1001 the room is counted in frames: the whole room is granted, one frame more refused', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const { p, gen, ids: [a, b, c] } = lane([[0, fr(60)], [fr(60), fr(120)], [fr(120), fr(180)]], fps)
    addT(p, gen, b, c, fr(20))
    const ab = addT(p, gen, a, b, fr(11)) // b → [49, 109], c → [89, 149]: 40 frames of b are free
    // Measured where b stands now, those 40 frames are a microsecond shorter
    // than the 40 frames the chip offers from A's end.
    expect(fr(89) - fr(49)).not.toBe(fr(60) - fr(20))
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyUpdateTransition(p, ab, { duration_us: fr(60) - fr(19) })))
      .toEqual({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: ab, duration: fr(60) - fr(19) } })
    expect(p).toEqual(before)
    applyUpdateTransition(p, ab, { duration_us: fr(60) - fr(20) })
    expect(spans(p)).toEqual([[0, fr(60)], [fr(20), fr(80)], [fr(60), fr(120)]])
  })

  it('linked picture and sound: the picture transition and every crossfade come along', () => {
    const { p, gen, v, a } = linkedChain()
    applyAddTransition(p, gen, v[1], v[2], 500_000, CROSSFADE)
    const ab = applyAddTransition(p, gen, v[0], v[1], 500_000, CROSSFADE).id
    const { actor, logged } = loggingActor(p, gen)
    dispatchOk(actor, 'update_transition', { transition: ab, duration_us: M })
    const after = actor.snapshot()
    expect(root(after).transitions).toHaveLength(4)
    expect(reconcileDrops(logged)).toEqual([])
    expect([v[1], a[1], v[2], a[2]].map((id) => span(after, id))).toEqual([[M, 3 * M], [M, 3 * M], [2_500_000, 4_500_000], [2_500_000, 4_500_000]])
    expect(audioTransitionOf(after, a[0])!.duration_us).toBe(M)
  })

  it('a resize or removal whose run reaches the outgoing clip through a link is refused, naming the edit', () => {
    const { p, gen, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M)
    const ab = addT(p, gen, a, b, M)
    root(p).links.push({ id: 'g', members: [a, c].sort() }) // linked after both transitions exist
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyUpdateTransition(p, ab, { duration_us: 500_000 })))
      .toEqual({ error: 'TransitionParticipantsShareLink', from: a, to: c, edit: 'update' })
    expect(expectCmdErr(() => applyRemoveTransition(p, ab, gen)))
      .toEqual({ error: 'TransitionParticipantsShareLink', from: a, to: c, edit: 'remove' })
    expect(p).toEqual(before)
  })

  it('a crossfade into the run from a layer that stays refuses, naming that crossfade', () => {
    const { p, ab, fade } = musicIntoRun(500_000)
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyUpdateTransition(p, ab, { duration_us: M }))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationMismatch', transition: fade, duration: 500_000, overlap: M },
    })
    expect(p).toEqual(before)
  })

  // The sound crossfade at the cut follows the picture window (ADR 0177): a
  // resize grows it by the frames the incoming clip moves left (left edge) or
  // the outgoing clip's tail grows (right edge), and refuses up front, as an
  // add does, when the grown crossfade would not fit its sound clips.
  /** v1 | v2 with their sound crossfading over 0.5 s (a1's tail runs to
   *  2.5 s), then a 0.5 s picture transition that carries it: v2 and a2 move
   *  to 1.5 s and the crossfade grows to 1 s, half of a2. */
  function carriedResize(soundMediaUs?: number) {
    const cut = linkedCut()
    if (soundMediaUs !== undefined) {
      // v1's sound recorded apart: a1 plays its own media, the sole sound of v1's link.
      addMedia(cut.p, 's', 'Audio', soundMediaUs)
      ;(layerOf(cut.p, cut.a1).params as { media: string }).media = 's'
    }
    const fade = applyAddTransition(cut.p, cut.gen, cut.a1, cut.a2, 500_000, CROSSFADE, 'extend').id
    const tid = applyAddTransition(cut.p, cut.gen, cut.v1, cut.v2, 500_000, CROSSFADE).id
    return { ...cut, fade, tid }
  }
  const soundOutOfRange = (fade: string, duration: number, requested: number) =>
    ({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: fade, duration, requested } })

  it('a resize that would grow the carried sound crossfade past its sound clip refuses before anything moves, naming it', () => {
    const { p, fade, tid } = carriedResize()
    const before = structuredClone(p)
    // Left edge to 1.7 s: a2 moves to 0.3 s, a 2.2 s crossfade over a 2 s clip.
    expect(expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 1_700_000, extended_us: 0 })))
      .toEqual(soundOutOfRange(fade, 2_200_000, 1_700_000))
    // Right edge 1.2 s out: a1's tail runs to 3.7 s, 0.2 s past a2's end.
    expect(expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 1_700_000, extended_us: 1_200_000 })))
      .toEqual(soundOutOfRange(fade, 2_200_000, 1_700_000))
    // A duration-only resize grows by the left edge's rule.
    expect(expectCmdErr(() => applyUpdateTransition(p, tid, { duration_us: 1_700_000 })))
      .toEqual(soundOutOfRange(fade, 2_200_000, 1_700_000))
    expect(p).toEqual(before)
  })

  /** The transition bar of `tid` as the timeline builds it from what IPC
   *  hands the renderer, read through its own (narrower) types, and whether
   *  `update_transition` takes a resize. */
  function bar(p: Project, gen: IdGen, tid: string) {
    const { actor } = loggingActor(structuredClone(p), gen)
    const summary = buildProjectSummary(p, actor.historyStatus(), () => ({ source: 'present', quick_proxy: true, full_proxy: true, conform: true }))
    const comp = summary.compositions[p.root_id] as unknown as CutGateComposition
    const mediaDurationUs = (id: string) => summary.media.find((m) => m.id === id)?.duration_us
    const chip = comp.tracks.flatMap((t) => transitionChipsForTrack(t, comp, mediaDurationUs)).find((c) => c.transition.id === tid)!
    const accepts = (args: { durationUs: number; extendedUs: number }) => loggingActor(structuredClone(p), gen).actor
      .dispatch('update_transition', { transition: tid, duration_us: args.durationUs, extended_us: args.extendedUs }).ok
    return { chip, accepts }
  }

  it('each transition bar edge stops where the update stops taking it', () => {
    const { p, gen, tid } = carriedResize()
    const { chip, accepts } = bar(p, gen, tid)
    const fps = { fpsNum: 30, fpsDen: 1 }
    const frame = timeUsAtFrame(1, 30, 1)
    // Dragged all the way out. The clips' media leave more tail than any room here.
    const left = transitionLeftEdgeClampUs({
      targetUs: -100 * M, aStartUs: chip.leftLimitUs, aEndUs: chip.endUs, bStartUs: chip.startUs, bEndUs: chip.rightLimitUs,
      extendedUs: chip.transition.extended_us, soundRoomFrames: chip.soundRoomFrames.left, ...fps,
    })
    const right = transitionRightEdgeClampUs({
      targetUs: 100 * M, bStartUs: chip.startUs, bEndUs: chip.rightLimitUs, aEndUs: chip.endUs,
      tailHandleUs: Infinity, soundRoomFrames: chip.soundRoomFrames.right, ...fps,
    })
    expect([left, right]).toEqual([500_000, 3 * M]) // inside the picture's own room: [0, 3.5 s]
    expect([left, left - frame].map((l) => accepts(transitionLeftEdgeDragArgs(chip.transition, chip.endUs, l)))).toEqual([true, false])
    expect([right, right + frame].map((r) => accepts(transitionRightEdgeDragArgs(chip.transition, chip.endUs, chip.startUs, r)))).toEqual([true, false])
  })

  it('the bar\'s right edge stops where the outgoing sound runs out of media', () => {
    // a1's media runs 0.31 s past a1's end once the sound crossfade borrowed
    // its 0.5 s: 9⅓ frames, fewer than the incoming sound's room.
    const { p, gen, tid } = carriedResize(2_500_000 + 310_000)
    const { chip, accepts } = bar(p, gen, tid)
    const frame = timeUsAtFrame(1, 30, 1)
    // Dragged all the way out. The picture's media leaves more tail than any room here.
    const right = transitionRightEdgeClampUs({
      targetUs: 100 * M, bStartUs: chip.startUs, bEndUs: chip.rightLimitUs, aEndUs: chip.endUs,
      tailHandleUs: Infinity, soundRoomFrames: chip.soundRoomFrames.right, fpsNum: 30, fpsDen: 1,
    })
    expect([right, right + frame].map((r) => accepts(transitionRightEdgeDragArgs(chip.transition, chip.endUs, chip.startUs, r)))).toEqual([true, false])
  })
})

// Removing a placement transition moves the incoming clip back right with its
// run, so the cut comes back and nothing the run carries is lost (ADR 0048).
describe('remove_transition moves the incoming clip back with what its transitions and links join to it', () => {
  it('removing A→B moves B and C back together: the cut A|B returns and B→C stays', () => {
    const { actor, logged, ids: [a, b, c] } = actorWith(threeClips)
    const bc = addVia(actor, b, c, M)
    const ab = addVia(actor, a, b, M)
    const before = actor.snapshot()
    dispatchOk(actor, 'remove_transition', { transition: ab })
    expect(transitionIds(actor.snapshot())).toEqual([bc])
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, 2 * M], [2 * M, 4 * M], [3 * M, 5 * M]])
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
  })

  it('at 30000/1001 a carried transition takes the overlap it lands with', () => {
    const fps = { num: 30_000, den: 1001 }
    const fr = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    // The restore moves the pair 11 frames, which changes the µs length of
    // the same 20-frame B→C overlap.
    expect(fr(120) - fr(100)).not.toBe(fr(109) - fr(89))
    const { actor, logged, ids: [a, b, c] } = actorWith([[0, fr(60)], [fr(60), fr(120)], [fr(120), fr(180)]], fps)
    const bc = addVia(actor, b, c, fr(20))
    const ab = addVia(actor, a, b, fr(11))
    dispatchOk(actor, 'remove_transition', { transition: ab })
    expect(reconcileDrops(logged)).toEqual([])
    expect(spans(actor.snapshot())).toEqual([[0, fr(60)], [fr(60), fr(120)], [fr(100), fr(160)]])
    expect(root(actor.snapshot()).transitions.find((t) => t.id === bc)).toMatchObject({ duration_us: fr(120) - fr(100), extended_us: 0 })
  })

  it('a run member whose way back is occupied refuses, naming that member', () => {
    const { p, gen, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M)
    const ab = addT(p, gen, a, b, M) // b → [1 s, 3 s], c → [2 s, 4 s]
    applyAddLayer(p, gen, root(p).tracks[0].id, color(), 4_500_000, 6 * M) // c's way back to [3 s, 5 s] is taken
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyRemoveTransition(p, ab, gen))).toEqual({ error: 'TransitionRestoreCollision', layer: c })
    expect(p).toEqual(before)
  })

  it('a locked clip the removal would carry refuses, naming it', () => {
    const { p, gen, ids: [a, b, c] } = lane(threeClips)
    addT(p, gen, b, c, M)
    const ab = addT(p, gen, a, b, M)
    layerOf(p, c).locked = true
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyRemoveTransition(p, ab, gen))).toEqual({ error: 'LayerLocked', layer: c })
    expect(p).toEqual(before)
  })

  it('a crossfade into the run from a layer that stays refuses, naming that crossfade', () => {
    const { p, gen, ab, fade } = musicIntoRun(500_000)
    const before = structuredClone(p)
    expect(expectCmdErr(() => applyRemoveTransition(p, ab, gen))).toEqual({
      error: 'ValidationFailed', detail: { rule: 'TransitionDurationMismatch', transition: fade, duration: 500_000, overlap: 0 },
    })
    expect(p).toEqual(before)
  })

  it('an audio removal moves the incoming sound to a free lane with the sound its crossfade leads into', () => {
    const { p, gen, v, a } = linkedChain()
    applyAddTransition(p, gen, v[1], v[2], M, CROSSFADE)
    applyAddTransition(p, gen, v[0], v[1], M, CROSSFADE)
    const sound = audioTransitionOf(p, a[0])!
    const onward = audioTransitionOf(p, a[1])!
    const { actor, logged } = loggingActor(p, gen)
    dispatchOk(actor, 'remove_transition', { transition: sound.id })
    const after = actor.snapshot()
    // Picture stays where it is; the sounds change lane, not time.
    expect(transitionIds(after)).toEqual(transitionIds(p).filter((id) => id !== sound.id))
    expect(transitionIds(after)).toContain(onward.id)
    expect(reconcileDrops(logged)).toEqual([])
    expect([a[1], a[2]].map((id) => span(after, id))).toEqual([a[1], a[2]].map((id) => span(p, id)))
    const laneOf = (id: string) => root(after).tracks.find((t) => t.layers.some((l) => l.id === id))!.id
    expect(laneOf(a[1])).toBe(laneOf(a[2]))
    expect(laneOf(a[1])).not.toBe(laneOf(a[0]))
  })
})

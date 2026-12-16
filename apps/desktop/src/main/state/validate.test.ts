// apps/desktop/src/main/state/validate.test.ts
import { describe, it, expect } from 'vitest'
import { seededGen } from './ids'
import { blankProject } from './model'
import type { Project, Layer, LayerParams } from './model'
import { validate } from './validate'
import { isValidationFailure } from './errors'
import { timeUsAtFrame } from './snap'
import { root, withGroup } from './__tests__/fixtures/project'
import { applyAddLayer, defaultTransform } from './mutations/add'
import { createActor } from './actor'
import { loadProjectFromJson, serializeProjectToJson } from './persistence'
import type { GridRepair } from './serialize'

function colorLayer(id: string, t0: number, t1: number): Layer {
  const params: LayerParams = { kind: 'Color', color: { mode: 'Static', value: { r: 255, g: 0, b: 0, a: 255 } }, width: 1920, height: 1080 }
  return { id, label: null, t_start_us: t0, t_end_us: t1, enabled: true, locked: false, metadata: {}, params, effects: [] }
}
function audioLayer(id: string, media: string, t0: number, t1: number): Layer {
  const params: LayerParams = { kind: 'Audio', media, src_in_us: 0, src_out_us: t1 - t0, gain_db: { mode: 'Static', value: 0 }, pan: { mode: 'Static', value: 0 }, fade_in_us: 0, fade_out_us: 0, mute: false, role: 'music' }
  return { id, label: null, t_start_us: t0, t_end_us: t1, enabled: true, locked: false, metadata: {}, params, effects: [] }
}
const BLACK = { r: 0, g: 0, b: 0, a: 255 }
function expectRule(p: Project, rule: string) {
  try { validate(p); throw new Error(`expected ${rule}, but validate passed`) }
  catch (e) { if (!isValidationFailure(e)) throw e; expect(e.err.rule).toBe(rule) }
}
/** Fixture times below are all CANONICAL on the blank project's 30/1 grid
 *  (multiples of 100_000 µs = 3 frames), so a fixture never trips the grid
 *  backstop while a different rule is under test. */

describe('validate', () => {
  it('passes a blank project', () => { expect(() => validate(blankProject(seededGen(), 't'))).not.toThrow() })

  it('rejects zero canvas width/height and fps', () => {
    const p = blankProject(seededGen(), 't'); root(p).width = 0; expectRule(p, 'InvalidCanvas')
    const q = blankProject(seededGen(), 't'); root(q).fps = { num: 0, den: 1 }; expectRule(q, 'InvalidFps')
  })

  it('rejects a rate that has no frame grid, whatever the damaged file holds', () => {
    for (const fps of [undefined, null, {}, { num: 30 }, { den: 1 }, { num: '30', den: 1 }, { num: -30, den: 1 }, { num: 0.5, den: 1 }]) {
      const p = blankProject(seededGen(), 't'); root(p).fps = fps as never; expectRule(p, 'InvalidFps')
    }
  })

  it('still opens a project saved with a fractional rate', () => {
    const p = blankProject(seededGen(), 't'); root(p).fps = { num: 29.97, den: 1 }
    expect(() => validate(p)).not.toThrow()
  })

  it('rejects two overlapping visual layers on one track', () => {
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('a', 0, 1_000_000), colorLayer('b', 500_000, 1_500_000)]
    expectRule(p, 'LayerOverlap')
  })

  it('allows a visual + an audio layer to coexist on one track', () => {
    const p = blankProject(seededGen(), 't')
    p.media_pool['m'] = { id: 'm', label: null, path_abs: '/x', path_rel: null, kind: 'Audio', metadata: { duration_us: 2_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null }
    root(p).tracks[0].layers = [colorLayer('a', 0, 1_000_000), audioLayer('b', 'm', 0, 1_000_000)]
    expect(() => validate(p)).not.toThrow()
  })

  it('accepts audio crossfades and rejects mixed or non-crossfade participants', () => {
    const mediaItem = { id: 'm', label: null, path_abs: '/x', path_rel: null, kind: 'Audio' as const, metadata: { duration_us: 10_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' as const }, conform_path: null, waveform_path: null, thumbnails_dir: null }
    // Two audio participants can crossfade.
    const p = blankProject(seededGen(), 't')
    p.media_pool['m'] = mediaItem
    root(p).tracks[0].layers = [audioLayer('a', 'm', 0, 1_000_000), audioLayer('b', 'm', 800_000, 1_800_000)]
    root(p).transitions = [{ id: 'tr', from_layer: 'a', to_layer: 'b', duration_us: 200_000, kind: { kind: 'Crossfade' }, extended_us: 0 }]
    expect(() => validate(p)).not.toThrow()
    root(p).transitions[0].kind = { kind: 'Wipe', direction: 'left' }
    expectRule(p, 'TransitionUnsupportedLayerKind')
    // Audio to-layer behind a visual from-layer.
    const q = blankProject(seededGen(), 't')
    q.media_pool['m'] = mediaItem
    root(q).tracks[0].layers = [colorLayer('a', 0, 1_000_000), audioLayer('b', 'm', 800_000, 1_800_000)]
    root(q).transitions = [{ id: 'tr', from_layer: 'a', to_layer: 'b', duration_us: 200_000, kind: { kind: 'Crossfade' }, extended_us: 0 }]
    try { validate(q); throw new Error('expected TransitionUnsupportedLayerKind, but validate passed') }
    catch (e) { if (!isValidationFailure(e)) throw e; expect(e.err).toEqual({ rule: 'TransitionUnsupportedLayerKind', transition: 'tr', layer: 'b' }) }
  })

  it('rejects an inverted layer range', () => {
    const p = blankProject(seededGen(), 't'); root(p).tracks[0].layers = [colorLayer('a', 1_000_000, 1_000_000)]
    expectRule(p, 'InvalidLayerRange')
  })

  it('rejects a duplicate layer id across tracks', () => {
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('dup', 0, 100_000)]
    root(p).tracks[1].layers = [colorLayer('dup', 0, 100_000)]
    expectRule(p, 'DuplicateLayerId')
  })

  it('rejects a link below 2 members, a missing member, and a layer in two links', () => {
    const p = blankProject(seededGen(), 't'); root(p).tracks[0].layers = [colorLayer('a', 0, 100_000)]
    root(p).links = [{ id: 'g', members: ['a'] }]; expectRule(p, 'LinkBelowMinSize')
    const q = blankProject(seededGen(), 't'); root(q).tracks[0].layers = [colorLayer('a', 0, 100_000)]
    root(q).links = [{ id: 'g', members: ['a', 'ghost'] }]; expectRule(q, 'LinkMemberMissing')
    const r = blankProject(seededGen(), 't'); root(r).tracks[0].layers = [colorLayer('a', 0, 100_000), colorLayer('b', 200_000, 300_000)]
    root(r).links = [{ id: 'g1', members: ['a', 'b'] }, { id: 'g2', members: ['a', 'b'] }]; expectRule(r, 'LayerInMultipleLinks')
  })

  it('does NOT reject out-of-range keyframes (intentional, see validateLayerParams)', () => {
    const p = blankProject(seededGen(), 't')
    const l = colorLayer('a', 0, 100_000)
    ;(l.params as any).color = { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [{ id: 'k', t_us: -50_000, value: { r: 1, g: 2, b: 3, a: 4 }, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] }
    root(p).tracks[0].layers = [l]
    expect(() => validate(p)).not.toThrow()
  })

  it('does NOT reject an OFF-GRID keyframe time (content-glued rebases move keys by a delta)', () => {
    // The complement of the rule below: an endpoint off the grid is rejected, a
    // keyframe off the grid is not. Re-snapping a rebased key would dedupe-merge
    // colliding keys and lose authored data — see validateLayerParams.
    const p = blankProject(seededGen(), 't')
    const l = colorLayer('a', 0, 100_000)
    ;(l.params as any).color = { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [{ id: 'k', t_us: 33_334, value: { r: 1, g: 2, b: 3, a: 4 }, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] }
    root(p).tracks[0].layers = [l]
    expect(() => validate(p)).not.toThrow()
  })
})

describe('validate — frame-grid backstop', () => {
  it('rejects an off-grid t_start_us / t_end_us with the offending field, time, rate and the value to retry with', () => {
    // 2_999_999 µs is 1 µs below frame 90 at 30/1.
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('a', 2_999_999, 4_000_000)]
    try { validate(p); throw new Error('expected OffGridLayerBoundary, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'OffGridLayerBoundary', layer: 'a', field: 't_start_us', t: 2_999_999, fps: { num: 30, den: 1 }, grid: 'frame', snap_to: 3_000_000 })
    }
    const q = blankProject(seededGen(), 't')
    root(q).tracks[0].layers = [colorLayer('a', 0, 2_999_999)]
    try { validate(q); throw new Error('expected OffGridLayerBoundary, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'OffGridLayerBoundary', layer: 'a', field: 't_end_us', t: 2_999_999, fps: { num: 30, den: 1 }, grid: 'frame', snap_to: 3_000_000 })
    }
  })

  // Audio and visual kinds asserted side by side: a predicate that had kept a
  // separate lattice for audio would pass the visual half and fail the audio one.
  it('holds every layer kind, Audio included, to the composition frame grid', () => {
    const audioMedia = (p: Project) => {
      p.media_pool['m'] = { id: 'm', label: null, path_abs: '/x', path_rel: null, kind: 'Audio', metadata: { duration_us: 10_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null }
    }
    // 29.97, where the two lattices genuinely differ: frame 1 is 33_367 µs and
    // sample 1602 is 33_375 µs, so a sample boundary is off the frame grid.
    const FPS = { num: 30000, den: 1001 }
    const FRAME_1 = 33_367
    const SAMPLE_1602 = 33_375
    const at = (layer: Layer, withMedia: boolean) => {
      const p = blankProject(seededGen(), 't')
      root(p).fps = FPS
      root(p).duration_us = timeUsAtFrame(2, FPS.num, FPS.den) // encloses the tail
      if (withMedia) audioMedia(p)
      root(p).tracks[0].layers = [layer]
      return p
    }

    expect(() => validate(at(audioLayer('a', 'm', 0, FRAME_1), true))).not.toThrow()
    expect(() => validate(at(colorLayer('v', 0, FRAME_1), false))).not.toThrow()

    for (const [layer, withMedia] of [[audioLayer('a', 'm', 0, SAMPLE_1602), true], [colorLayer('v', 0, SAMPLE_1602), false]] as const) {
      try { validate(at(layer, withMedia)); throw new Error(`expected OffGridLayerBoundary for a sample-aligned ${layer.params.kind} edge at 29.97`) }
      catch (e) {
        if (!isValidationFailure(e)) throw e
        expect(e.err).toEqual({ rule: 'OffGridLayerBoundary', layer: layer.id, field: 't_end_us', t: SAMPLE_1602, fps: FPS, grid: 'frame', snap_to: FRAME_1 })
      }
    }
  })

  it('does not flag abutting audio layers as overlapping, and catches one frame of overlap', () => {
    // The half-open `[t_start, t_end)` comparison gives this for free — the
    // regression exists so nobody "fixes" it with a tolerance.
    const fps = { num: 30000, den: 1001 }
    const f = (i: number) => timeUsAtFrame(i, fps.num, fps.den)
    const withAudio = (layers: Layer[]) => {
      const p = blankProject(seededGen(), 't')
      root(p).fps = fps
      p.media_pool['m'] = { id: 'm', label: null, path_abs: '/x', path_rel: null, kind: 'Audio', metadata: { duration_us: 10_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null }
      root(p).duration_us = f(60)
      root(p).tracks[0].layers = layers
      return p
    }
    expect(() => validate(withAudio([audioLayer('a', 'm', f(0), f(30)), audioLayer('b', 'm', f(30), f(60))]))).not.toThrow()
    expectRule(withAudio([audioLayer('a', 'm', f(0), f(31)), audioLayer('b', 'm', f(30), f(60))]), 'LayerOverlap')
  })

  it('accepts canonical endpoints at a fractional rate; an off-grid duration is refused before its layers', () => {
    // At 30000/1001 frame 1 is 33_367 µs, not 33_366 — the divergence that makes a
    // hand-computed grid wrong.
    const p = blankProject(seededGen(), 't')
    root(p).fps = { num: 30000, den: 1001 }
    root(p).duration_us = 33_367
    root(p).tracks[0].layers = [colorLayer('a', 0, 33_367)]
    expect(() => validate(p)).not.toThrow()
    const q = blankProject(seededGen(), 't')
    root(q).fps = { num: 30000, den: 1001 }
    root(q).duration_us = 33_366
    root(q).tracks[0].layers = [colorLayer('a', 0, 33_366)]
    expectRule(q, 'OffGridTime') // composition duration is checked first
  })

  it('rejects a layer end one µs short of a frame at a fractional rate, naming that frame', () => {
    const fps = { num: 30000, den: 1001 }
    const p = blankProject(seededGen(), 't')
    root(p).fps = fps
    root(p).duration_us = timeUsAtFrame(2, fps.num, fps.den)
    const frame1 = timeUsAtFrame(1, fps.num, fps.den)
    root(p).tracks[0].layers = [colorLayer('a', 0, frame1 - 1)]
    try { validate(p); throw new Error('expected OffGridLayerBoundary, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'OffGridLayerBoundary', layer: 'a', field: 't_end_us', t: frame1 - 1, fps, grid: 'frame', snap_to: frame1 })
    }
  })

  it('rejects a negative t_start_us as a BOUNDS failure, not an off-grid one', () => {
    // -1_000_000 is frame -30 at 30/1 — perfectly canonical, so the grid predicate
    // waves it through. This is the rule that catches it, and reporting it as
    // "off grid" instead would point the caller at the wrong fix.
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('a', -1_000_000, 1_000_000)]
    try { validate(p); throw new Error('expected NegativeLayerStart, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'NegativeLayerStart', layer: 'a', t_start: -1_000_000 })
    }
    // A layer starting exactly at 0 is fine — the bound is inclusive.
    const q = blankProject(seededGen(), 't')
    root(q).tracks[0].layers = [colorLayer('a', 0, 1_000_000)]
    expect(() => validate(q)).not.toThrow()
  })

  it('rejects an off-grid composition.duration_us', () => {
    const p = blankProject(seededGen(), 't')
    root(p).duration_us = 2_999_999
    try { validate(p); throw new Error('expected OffGridTime, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'OffGridTime', entity: 'Composition', id: p.root_id, field: 'duration_us', t: 2_999_999, fps: { num: 30, den: 1 }, snap_to: 3_000_000 })
    }
  })

  it('rejects an off-grid marker t_us / end_t_us', () => {
    const p = blankProject(seededGen(), 't')
    root(p).markers = [{ id: 'mk', t_us: 2_999_999, end_t_us: null, label: 'm', note: '', color: { r: 0, g: 0, b: 0, a: 255 }, anchor: null }]
    try { validate(p); throw new Error('expected OffGridTime, but validate passed') }
    catch (e) {
      if (!isValidationFailure(e)) throw e
      expect(e.err).toEqual({ rule: 'OffGridTime', entity: 'Marker', id: 'mk', field: 't_us', t: 2_999_999, fps: { num: 30, den: 1 }, snap_to: 3_000_000 })
    }
    const q = blankProject(seededGen(), 't')
    root(q).markers = [{ id: 'mk', t_us: 0, end_t_us: 2_999_999, label: 'm', note: '', color: { r: 0, g: 0, b: 0, a: 255 }, anchor: null }]
    expectRule(q, 'OffGridTime')
  })

  it('does NOT require transition.duration_us to be a canonical time (it is a distance)', () => {
    // At 30000/1001 a 1-frame transition at cut frame 1 is 33_366 µs — off the
    // grid as an absolute time, exactly right as a distance. Both endpoints are
    // canonical and overlap === duration_us, so validate must accept it.
    const p = blankProject(seededGen(), 't')
    root(p).fps = { num: 30000, den: 1001 }
    const cut = 33_367            // frame 1
    const fromEnd = 66_733        // frame 2
    root(p).duration_us = 100_100 // frame 3
    root(p).tracks[0].layers = [colorLayer('a', 0, fromEnd), colorLayer('b', cut, 100_100)]
    root(p).transitions = [{ id: 'tr', from_layer: 'a', to_layer: 'b', duration_us: fromEnd - cut, kind: { kind: 'Crossfade' }, extended_us: 0 }]
    expect(fromEnd - cut).toBe(33_366) // NOT a canonical time
    expect(() => validate(p)).not.toThrow()
  })
})

// ── The composition container (ADR 0052 §3–§6) ───────────────────────────────
describe('validate — compositions', () => {
  const twoComps = () => {
    const gen = seededGen()
    return { gen, ...withGroup(blankProject(gen, 't'), gen, (g, view) => applyAddLayer(view, gen, g.tracks[0].id, colorLayer('gl', 0, 1_000_000).params, 0, 1_000_000)) }
  }

  it('passes a root + Group project, and a Group with layers of its own', () => {
    const { p } = twoComps()
    expect(Object.keys(p.compositions)).toHaveLength(2)
    expect(() => validate(p)).not.toThrow()
  })
  it('CompositionLatticeMismatch: a 25 fps Group under a 30 fps root', () => {
    const { p, groupId } = twoComps()
    p.compositions[groupId].fps = { num: 25, den: 1 }
    try { validate(p); throw new Error('expected CompositionLatticeMismatch') }
    catch (e) { if (!isValidationFailure(e)) throw e; expect(e.err).toEqual({ rule: 'CompositionLatticeMismatch', composition: groupId, field: 'fps' }) }
  })
  it('tolerates src_out_us past the referenced composition\'s duration (overhang, ADR 0052 §6)', () => {
    const { p, refLayerId, groupId } = twoComps()
    const ref = root(p).tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!
    expect(ref.params.kind).toBe('CompositionRef')
    if (ref.params.kind !== 'CompositionRef') return
    ref.params.src_out_us = p.compositions[groupId].duration_us + 10_000_000
    expect(() => validate(p)).not.toThrow()
    // …but the window itself must still be well-formed.
    ref.params.src_in_us = ref.params.src_out_us
    expectRule(p, 'InvalidSrcRange')
  })
  it('DuplicateLayerId spans compositions', () => {
    const { p, groupId } = twoComps()
    const rootLayer = root(p).tracks.flatMap((t) => t.layers)[0]
    p.compositions[groupId].tracks[1].layers = [colorLayer(rootLayer.id, 0, 1_000_000)]
    expectRule(p, 'DuplicateLayerId')
  })
  it('DuplicateMarkerId spans compositions', () => {
    const { p, groupId } = twoComps()
    const m = { id: 'mk', t_us: 0, end_t_us: null, label: 'm', note: '', color: { r: 0, g: 0, b: 0, a: 255 }, anchor: null }
    root(p).markers = [structuredClone(m)]
    p.compositions[groupId].markers = [structuredClone(m)]
    expectRule(p, 'DuplicateMarkerId')
  })
  // An anchor is checked against ONE composition's own layer set, exactly as
  // link members are: the two timelines share no origin, so no `t_us` could be
  // derived from a tie that crosses one.
  it('MarkerAnchorNotInComposition: an anchor may not reach into another composition', () => {
    const { p, groupId } = twoComps()
    const groupLayer = p.compositions[groupId].tracks.flatMap((t) => t.layers)[0]
    root(p).markers = [{ id: 'mk', t_us: 0, end_t_us: null, label: 'm', note: '', color: BLACK, anchor: { layer: groupLayer.id, src_us: 0 } }]
    expectRule(p, 'MarkerAnchorNotInComposition')
  })
  // The derivation reads `params.src_in_us`, so a kind that has none cannot
  // carry an anchor at all — refused as unrepresentable, not tolerated as inert.
  it('MarkerAnchorLayerHasNoSourceWindow: a Color layer cannot be anchored to', () => {
    const { p, groupId } = twoComps()
    const colorLayerId = p.compositions[groupId].tracks.flatMap((t) => t.layers)[0].id
    p.compositions[groupId].markers = [{ id: 'mk', t_us: 0, end_t_us: null, label: 'm', note: '', color: BLACK, anchor: { layer: colorLayerId, src_us: 0 } }]
    expectRule(p, 'MarkerAnchorLayerHasNoSourceWindow')
  })
  // HIBERNATING is a legal state, not a broken project: a trim that pushes
  // `src_us` out of the window must not make the project unopenable, because the
  // marker is exactly what un-trimming brings back.
  it('accepts an anchor whose src_us is outside the layer window (hibernating)', () => {
    const { p, refLayerId } = twoComps()
    const params = root(p).tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!.params as { src_out_us: number }
    root(p).markers = [{ id: 'mk', t_us: 0, end_t_us: null, label: 'm', note: '', color: BLACK, anchor: { layer: refLayerId, src_us: params.src_out_us + 10_000_000 } }]
    expect(() => validate(p)).not.toThrow()
  })
  it('LinkMemberMissing: a link may not reach into another composition', () => {
    const { p, groupId } = twoComps()
    const groupLayer = p.compositions[groupId].tracks[0].layers[0]
    const rootLayer = root(p).tracks.flatMap((t) => t.layers)[0]
    root(p).links = [{ id: 'g', members: [groupLayer.id, rootLayer.id].sort() }]
    expectRule(p, 'LinkMemberMissing')
  })
  it('CompositionMissing / RootReferenced / RootMissing / CompositionIdMismatch', () => {
    const { p, refLayerId } = twoComps()
    const ref = () => root(p).tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!.params as Extract<LayerParams, { kind: 'CompositionRef' }>
    const q = structuredClone(p); (root(q).tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!.params as Extract<LayerParams, { kind: 'CompositionRef' }>).composition = 'ghost'
    expectRule(q, 'CompositionMissing')
    const r = structuredClone(p); (root(r).tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!.params as Extract<LayerParams, { kind: 'CompositionRef' }>).composition = r.root_id
    expectRule(r, 'RootReferenced')
    const s = structuredClone(p); s.root_id = 'ghost'
    expectRule(s, 'RootMissing')
    const t = structuredClone(p); t.compositions['other'] = t.compositions[ref().composition]
    expectRule(t, 'CompositionIdMismatch')
  })
  it('an orphan composition is legal', () => {
    const { p, refLayerId } = twoComps()
    for (const t of root(p).tracks) t.layers = t.layers.filter((l) => l.id !== refLayerId)
    expect(() => validate(p)).not.toThrow()
  })
})

describe('validate — every overlapping pair on a lane is authorised', () => {
  const crossfade = (id: string, from: string, to: string, duration_us: number) =>
    ({ id, from_layer: from, to_layer: to, duration_us, kind: { kind: 'Crossfade' as const }, extended_us: 0 })
  function overlapErr(p: Project) {
    try { validate(p) } catch (e) { if (isValidationFailure(e)) return e.err; throw e }
    throw new Error('expected LayerOverlap, but validate passed')
  }

  it('an earlier clip still open under a later one is checked even when a third clip reaches further', () => {
    // h→t is authorised and t→b is authorised, but h also runs into b over
    // [2M, 2.5M) and no transition covers that pair.
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('h', 0, 2_500_000), colorLayer('t', 2_000_000, 3_000_000), colorLayer('b', 2_000_000, 4_000_000)]
    root(p).transitions = [crossfade('ht', 'h', 't', 500_000), crossfade('tb', 't', 'b', 1_000_000)]
    expect(overlapErr(p)).toMatchObject({ rule: 'LayerOverlap', a: 'h', b: 'b' })
  })

  it('a clip between two transitions whose borrows meet passes: its neighbours only abut', () => {
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('a', 0, 3_000_000), colorLayer('m', 2_000_000, 4_000_000), colorLayer('c', 3_000_000, 5_000_000)]
    root(p).transitions = [crossfade('am', 'a', 'm', 1_000_000), crossfade('mc', 'm', 'c', 1_000_000)]
    expect(() => validate(p)).not.toThrow()
  })

  it('a fully borrowed tail passes whichever order the lane lists it and its incoming clip in', () => {
    for (const order of [['t', 'b'], ['b', 't']]) {
      const p = blankProject(seededGen(), 't')
      const spans: Record<string, Layer> = { t: colorLayer('t', 2_000_000, 3_000_000), b: colorLayer('b', 2_000_000, 4_000_000) }
      root(p).tracks[0].layers = order.map((id) => spans[id])
      root(p).transitions = [crossfade('tb', 't', 'b', 1_000_000)]
      expect(() => validate(p), order.join()).not.toThrow()
    }
  })

  it('a clip that starts later and ends earlier than its partner is refused even with a transition as long as itself', () => {
    const p = blankProject(seededGen(), 't')
    root(p).tracks[0].layers = [colorLayer('a', 0, 4_000_000), colorLayer('c', 1_000_000, 3_000_000)]
    root(p).transitions = [crossfade('ac', 'a', 'c', 2_000_000)]
    expect(overlapErr(p)).toMatchObject({ rule: 'LayerOverlap', a: 'a', b: 'c' })
  })

  it('visual and audio overlaps on one lane are judged per class', () => {
    const p = blankProject(seededGen(), 't')
    p.media_pool['m'] = { id: 'm', label: null, path_abs: '/x', path_rel: null, kind: 'Audio', metadata: { duration_us: 10_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null }
    root(p).tracks[0].layers = [
      colorLayer('v1', 0, 3_000_000), audioLayer('s1', 'm', 0, 3_000_000),
      colorLayer('v2', 2_000_000, 4_000_000), audioLayer('s2', 'm', 2_000_000, 4_000_000),
    ]
    root(p).transitions = [crossfade('v', 'v1', 'v2', 1_000_000), crossfade('s', 's1', 's2', 1_000_000)]
    expect(() => validate(p)).not.toThrow()
    // Without the audio crossfade the sound pair is unauthorised; the picture
    // pair's transition does not cover it.
    root(p).transitions = [crossfade('v', 'v1', 'v2', 1_000_000)]
    expect(overlapErr(p)).toMatchObject({ rule: 'LayerOverlap', a: 's1', b: 's2' })
  })

  describe('a saved project that already holds such a pair', () => {
    const AT = { dir: '/home/u/Film' }
    const media = { id: 'm', label: null, path_abs: '/home/u/Film/Media/m.mp4', path_rel: null, kind: 'Video' as const, metadata: { duration_us: 10_000_000 }, file_hash_blake3: '', file_size: 0, file_mtime: 0, imported_at: '<TS>', decode_route: { route: 'bypass' as const }, conform_path: null, waveform_path: null, thumbnails_dir: null }
    function videoLayer(id: string, t0: number, t1: number): Layer {
      const params: LayerParams = { kind: 'VideoClip', media: 'm', src_in_us: t0, src_out_us: t1, transform: defaultTransform(), opacity: { mode: 'Static', value: 1 }, crop: null, flip_h: false, flip_v: false, blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0 }
      return { id, label: null, t_start_us: t0, t_end_us: t1, enabled: true, locked: false, metadata: {}, params, effects: [] }
    }
    function srcOut(l: Layer): number { return (l.params as { src_out_us: number }).src_out_us }
    /** The shape the route above committed before validate checked every pair:
     *  picture h → t → b, and the linked sound beside it crossing the same way. */
    function saved(): Project {
      const p = blankProject(seededGen(), 't')
      p.media_pool['m'] = media
      const sound = (id: string, t0: number, t1: number) => ({ ...audioLayer(id, 'm', t0, t1), params: { ...audioLayer(id, 'm', t0, t1).params, src_in_us: t0, src_out_us: t1 } as LayerParams })
      root(p).tracks[0].layers = [videoLayer('h', 0, 2_500_000), videoLayer('t', 2_000_000, 3_000_000), videoLayer('b', 2_000_000, 4_000_000)]
      root(p).tracks[1].layers = [sound('sh', 0, 2_500_000), sound('st', 2_000_000, 3_000_000), sound('sb', 2_000_000, 4_000_000)]
      root(p).transitions = [
        { ...crossfade('tb', 't', 'b', 1_000_000), extended_us: 1_000_000 }, { ...crossfade('ht', 'h', 't', 500_000), extended_us: 500_000 },
        { ...crossfade('stb', 'st', 'sb', 1_000_000), extended_us: 1_000_000 }, { ...crossfade('sht', 'sh', 'st', 500_000), extended_us: 500_000 },
      ]
      root(p).links = [{ id: 'l1', members: ['h', 'sh'] }, { id: 'l2', members: ['sb', 'b'] }, { id: 'l3', members: ['st', 't'] }]
      return p
    }

    it('opens with the outgoing clip pulled back off the clip it ran into, and its emptied transition gone', () => {
      expect(overlapErr(saved())).toMatchObject({ rule: 'LayerOverlap', a: 'h', b: 'b' })
      const repairs: GridRepair[] = []
      const { project } = loadProjectFromJson(serializeProjectToJson(saved()), { ...AT, onGridRepair: (r) => repairs.push(...r) })
      expect(() => validate(project)).not.toThrow()
      const lane = (i: number) => root(project).tracks[i].layers.map((l) => [l.id, l.t_start_us, l.t_end_us, srcOut(l)])
      expect(lane(0)).toEqual([['h', 0, 2_000_000, 2_000_000], ['t', 2_000_000, 3_000_000, 3_000_000], ['b', 2_000_000, 4_000_000, 4_000_000]])
      expect(lane(1)).toEqual([['sh', 0, 2_000_000, 2_000_000], ['st', 2_000_000, 3_000_000, 3_000_000], ['sb', 2_000_000, 4_000_000, 4_000_000]])
      expect(root(project).transitions.map((t) => t.id)).toEqual(['tb', 'stb'])
      expect(repairs).toEqual(expect.arrayContaining([
        { entity: 'Layer', id: 'h', field: 't_end_us', from: 2_500_000, to: 2_000_000 },
        { entity: 'Layer', id: 'h', field: 'src_out_us', from: 2_500_000, to: 2_000_000 },
        { entity: 'Transition', id: 'ht', field: 'removed', from: false, to: true },
        { entity: 'Transition', id: 'sht', field: 'removed', from: false, to: true },
      ]))
      // Saved and opened again, it needs nothing more.
      const again: GridRepair[] = []
      loadProjectFromJson(serializeProjectToJson(project), { ...AT, onGridRepair: (r) => again.push(...r) })
      expect(again).toEqual([])
    })

    /** Opens `p` from its saved text, checks it validates and that a second
     *  save and open needs nothing more; returns the open's repairs. */
    function reopen(p: Project): { project: Project; repairs: GridRepair[] } {
      const repairs: GridRepair[] = []
      const { project } = loadProjectFromJson(serializeProjectToJson(p), { ...AT, onGridRepair: (r) => repairs.push(...r) })
      expect(() => validate(project)).not.toThrow()
      const again: GridRepair[] = []
      loadProjectFromJson(serializeProjectToJson(project), { ...AT, onGridRepair: (r) => again.push(...r) })
      expect(again).toEqual([])
      return { project, repairs }
    }
    const spans = (p: Project) => root(p).tracks[0].layers.map((l) => [l.id, l.t_start_us, l.t_end_us, l.enabled])
    const windows = (p: Project) => root(p).transitions.map((t) => [t.id, t.duration_us, t.extended_us])

    it('a retimed head and a Group head are pulled back with their source windows following their rates', () => {
      // A 3/2 retimed clip reads 1.5 s of source per second; a Group reads its
      // composition one to one.
      const retimed = (_p: Project) => ({ ...videoLayer('h', 0, 2_500_000), params: { ...videoLayer('h', 0, 2_500_000).params, src_out_us: 3_750_000, time_map: { kind: 'Affine', rate: { num: 3, den: 2 } } } as LayerParams })
      const grouped = (p: Project) => {
        const { p: q, groupId } = withGroup(p, seededGen(), (g, view) => { applyAddLayer(view, seededGen(), g.tracks[0].id, colorLayer('x', 0, 3_000_000).params, 0, 3_000_000) })
        Object.assign(p, q)
        return { ...colorLayer('h', 0, 2_500_000), params: { kind: 'CompositionRef', composition: groupId, src_in_us: 0, src_out_us: 2_500_000, transform: defaultTransform(), opacity: { mode: 'Static', value: 1 }, blend_mode: 'Normal' } as LayerParams }
      }
      for (const [name, head, srcOutAfter] of [['retimed', retimed, 3_000_000], ['group', grouped, 2_000_000]] as const) {
        const p = blankProject(seededGen(), 't')
        p.media_pool['m'] = media
        const h = head(p)
        root(p).tracks[0].layers = [h, videoLayer('t', 2_000_000, 3_000_000), videoLayer('b', 2_000_000, 4_000_000)]
        root(p).transitions = [{ ...crossfade('tb', 't', 'b', 1_000_000), extended_us: 1_000_000 }, { ...crossfade('ht', 'h', 't', 500_000), extended_us: 500_000 }]
        expect(() => validate(p), `${name} saved shape`).toThrow()
        const { project, repairs } = reopen(p)
        const opened = root(project).tracks[0].layers.find((l) => l.id === 'h')!
        expect([opened.t_end_us, srcOut(opened)], name).toEqual([2_000_000, srcOutAfter])
        expect(windows(project), name).toEqual([['tb', 1_000_000, 1_000_000]])
        expect(repairs, name).toEqual(expect.arrayContaining([{ entity: 'Layer', id: 'h', field: 'src_out_us', from: srcOut(h), to: srcOutAfter }]))
      }
    })

    it('a clip that starts together with the clip it runs into is parked past the track, switched off', () => {
      // The H/T/B lane after a trim of h's in-edge to the tail's start: all three
      // start at 2 s, and h runs into b with nothing between them.
      const p = blankProject(seededGen(), 't')
      root(p).tracks[0].layers = [colorLayer('h', 2_000_000, 2_500_000), colorLayer('t', 2_000_000, 3_000_000), colorLayer('b', 2_000_000, 4_000_000)]
      root(p).transitions = [{ ...crossfade('tb', 't', 'b', 1_000_000), extended_us: 1_000_000 }, { ...crossfade('ht', 'h', 't', 500_000), extended_us: 500_000 }]
      expect(overlapErr(p)).toMatchObject({ rule: 'LayerOverlap', a: 'h', b: 'b' })
      const { project, repairs } = reopen(p)
      expect(spans(project)).toEqual([['h', 4_000_000, 4_500_000, false], ['t', 2_000_000, 3_000_000, true], ['b', 2_000_000, 4_000_000, true]])
      expect(windows(project)).toEqual([['tb', 1_000_000, 1_000_000]])
      expect(repairs).toEqual(expect.arrayContaining([
        { entity: 'Layer', id: 'h', field: 'enabled', from: true, to: false },
        { entity: 'Transition', id: 'ht', field: 'removed', from: false, to: true },
      ]))
    })

    it('a short clip whose neighbours cross: the earlier neighbour comes back to the later one, and its transition shortens to what is left', () => {
      // Borrowed on the left: a's 0.6 s borrow over m, with c placed 0.6 s over m's end.
      const borrowed = blankProject(seededGen(), 't')
      root(borrowed).tracks[0].layers = [colorLayer('a', 0, 2_600_000), colorLayer('m', 2_000_000, 3_000_000), colorLayer('c', 2_400_000, 4_400_000)]
      root(borrowed).transitions = [{ ...crossfade('am', 'a', 'm', 600_000), extended_us: 600_000 }, crossfade('mc', 'm', 'c', 600_000)]
      expect(overlapErr(borrowed)).toMatchObject({ rule: 'LayerOverlap', a: 'a', b: 'c' })
      const one = reopen(borrowed).project
      expect(spans(one)).toEqual([['a', 0, 2_400_000, true], ['m', 2_000_000, 3_000_000, true], ['c', 2_400_000, 4_400_000, true]])
      expect(windows(one)).toEqual([['am', 400_000, 400_000], ['mc', 600_000, 0]])
      // Placed on both sides: what a loses is its own material, not a borrow.
      const placed = blankProject(seededGen(), 't')
      root(placed).tracks[0].layers = [colorLayer('a', 0, 2_000_000), colorLayer('m', 1_000_000, 2_500_000), colorLayer('c', 1_500_000, 3_500_000)]
      root(placed).transitions = [crossfade('am', 'a', 'm', 1_000_000), crossfade('mc', 'm', 'c', 1_000_000)]
      expect(overlapErr(placed)).toMatchObject({ rule: 'LayerOverlap', a: 'a', b: 'c' })
      const two = reopen(placed).project
      expect(spans(two)).toEqual([['a', 0, 1_500_000, true], ['m', 1_000_000, 2_500_000, true], ['c', 1_500_000, 3_500_000, true]])
      expect(windows(two)).toEqual([['am', 500_000, 0], ['mc', 1_000_000, 0]])
    })
  })

  function ok(r: { ok: true; value: unknown } | { ok: false; error: unknown }): unknown {
    if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`)
    return r.value
  }
  function laneActor() {
    const gen = seededGen()
    const actor = createActor({ initial: blankProject(gen, 'route'), idGen: gen, clock: () => '<TS>' })
    const track = root(actor.snapshot()).tracks[0].id
    const add = (s: number, e: number) => ok(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: s, t_end_us: e })) as string
    return { actor, add }
  }
  // The adds below are refused by add_transition's own bound before any id
  // (roomForWindowUs); validate is the backstop for the edits that have none.
  const tooLong = (duration: number) => ({ ok: false, error: { error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration } } })

  it('the real route: an extend add onto a fully borrowed tail is refused, and nothing changes', () => {
    const { actor, add } = laneActor()
    const a = add(0, 2_000_000)
    const b = add(2_000_000, 4_000_000)
    ok(actor.dispatch('add_transition', { from: a, to: b, duration_us: 1_000_000, placement: 'extend' })) // a → [0, 3M]
    // A split at the overlap start leaves a tail made only of borrowed material.
    const { left, right } = ok(actor.dispatch('split_layer', { layer: a, at_t_us: 2_000_000, escape_link: false })) as { left: string; right: string }
    const before = actor.snapshot()
    // Extending the head by half a second runs it into the tail AND into b.
    const r = actor.dispatch('add_transition', { from: left, to: right, duration_us: 500_000, placement: 'extend' })
    expect(r).toEqual(tooLong(500_000))
    expect(actor.snapshot()).toBe(before)
    expect(root(actor.snapshot()).tracks[0].layers.map((l) => l.id).sort()).toEqual([left, right, b].sort())
  })

  it('a borrow grown by update_transition into the window beyond its partner is refused by validate', () => {
    const { actor, add } = laneActor()
    const a = add(0, 2_000_000), m = add(2_000_000, 3_500_000), c = add(3_500_000, 5_500_000)
    ok(actor.dispatch('add_transition', { from: m, to: c, duration_us: 1_000_000 })) // c → [2.5M, 4.5M]
    const am = ok(actor.dispatch('add_transition', { from: a, to: m, duration_us: 500_000, placement: 'extend' })) as string // a → [0, 2.5M]
    const before = actor.snapshot()
    // Borrowing a full second runs a to 3M, across c's start.
    const r = actor.dispatch('update_transition', { transition: am, duration_us: 1_000_000, extended_us: 1_000_000 })
    expect(r).toMatchObject({ ok: false, error: { error: 'ValidationFailed', detail: { rule: 'LayerOverlap', a, b: c } } })
    expect(actor.snapshot()).toBe(before)
  })

  it('a short clip whose two transitions together want more than its length is refused, in either order', () => {
    // 0.6 s borrowed onto its left and 0.6 s placed onto its right of a 1 s
    // clip: the clips either side of it would cross over 0.2 s.
    for (const leftFirst of [true, false]) {
      const { actor, add } = laneActor()
      const a = add(0, 2_000_000), m = add(2_000_000, 3_000_000), c = add(3_000_000, 5_000_000)
      const left = () => actor.dispatch('add_transition', { from: a, to: m, duration_us: 600_000, placement: 'extend' })
      const right = () => actor.dispatch('add_transition', { from: m, to: c, duration_us: 600_000, placement: 'overlap' })
      ok(leftFirst ? left() : right())
      const before = actor.snapshot()
      const r = leftFirst ? right() : left()
      expect(r, `left first: ${leftFirst}`).toEqual(tooLong(600_000))
      expect(actor.snapshot()).toBe(before)
    }
  })

  it("the timeline's own gestures reach the same crossing and are refused: default adds either side of a clip, its right neighbour dragged up to it", () => {
    const { actor, add } = laneActor()
    const track = root(actor.snapshot()).tracks[0].id
    const a = add(0, 2_000_000), m = add(2_000_000, 3_500_000), c = add(3_500_000, 5_500_000)
    ok(actor.dispatch('add_transition', { from: a, to: m, duration_us: 1_000_000 })) // m → [1M, 2.5M]
    ok(actor.dispatch('move_layer', { layer: c, to_track: track, t_start_us: 2_500_000 }))
    const before = actor.snapshot()
    const r = actor.dispatch('add_transition', { from: m, to: c, duration_us: 1_000_000 }) // c → [1.5M, 3.5M], into a
    expect(r).toEqual(tooLong(1_000_000))
    expect(actor.snapshot()).toBe(before)
    // What m has left past a's window fits.
    ok(actor.dispatch('add_transition', { from: m, to: c, duration_us: 500_000 }))
    expect(() => validate(actor.snapshot())).not.toThrow()
  })
})

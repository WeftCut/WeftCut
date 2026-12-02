import { describe, it, expect } from 'vitest'
import type { Animated, Layer, LayerParams, Marker, MediaItem, Rgba, Track } from './model'
import {
  deriveTrackKindLabel, layerColorHint, hslToHex, markerColorHint, markerHibernating, markerShownEnd, mediaLabel, layerParamsView,
  buildProjectSummary,
} from './summary'
import { seededGen } from './ids'
import { blankProject } from './model'
import { createActor } from './actor'
import { mkProject, root, withGroup, groupedProject } from './__tests__/fixtures/project'
import { applyAddLayer, colorParams } from './mutations/add'
import type { MediaFiles } from './poolFiles'

const stat = <T>(value: T) => ({ mode: 'Static' as const, value })
const xf = () => ({ position: { mode: 'XY' as const, x: stat(0), y: stat(0) },  scale_x: stat(1), scale_y: stat(1), rotation_deg: stat(0), anchor_x: stat(0.5), anchor_y: stat(0.5), scale_linked: true })
function layer(id: string, params: LayerParams): Layer {
  return { id, label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false, metadata: {}, params, effects: [] }
}
function track(layers: Layer[]): Track {
  return { id: 't', label: null, enabled: true, locked: false, muted: false, solo: false, removable: true, role: null, transient: false, height_px: 64, layers }
}
const color = (rgba: Rgba): LayerParams => ({ kind: 'Color', color: stat(rgba), width: 1920, height: 1080 })

describe('hslToHex (mirror commands/mod.rs:647 hsl_to_hex)', () => {
  it('det-mode hue 0 is the constant #cb4d4d', () => {
    // c=(1-|2*.55-1|)*.55=.495, x=0, m=.3025 → R=round(.7975*255)=203, G=B=round(.3025*255)=77
    expect(hslToHex(0, 0.55, 0.55)).toBe('#cb4d4d')
  })
})

describe('layerColorHint (commands/mod.rs:629)', () => {
  it('Color layer uses its exact rgba hex', () => {
    expect(layerColorHint(layer('x', color({ r: 0x12, g: 0x34, b: 0x56, a: 255 })))).toBe('#123456')
  })
  it('Color layer with a keyframed color uses the first keyframe value', () => {
    const kf: LayerParams = { kind: 'Color', color: { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [{ id: 'k', t_us: 0, value: { r: 1, g: 2, b: 3, a: 255 }, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] }, width: 16, height: 16 }
    expect(layerColorHint(layer('x', kf))).toBe('#010203')
  })
  it('det-mode id (leading bytes 00 00) → hue 0 → #cb4d4d for a non-Color layer', () => {
    expect(layerColorHint(layer('00000000-0000-0000-0000-000000000005', { kind: 'Text', ...textParamsLite() }))).toBe('#cb4d4d')
  })
})

describe('deriveTrackKindLabel', () => {
  it('a track with a visual layer is "Video"', () => {
    expect(deriveTrackKindLabel(track([layer('a', color({ r: 0, g: 0, b: 0, a: 255 }))]))).toBe('Video')
  })
  it('an audio-only track is "Audio"', () => {
    const audio: LayerParams = { kind: 'Audio', media: 'm', src_in_us: 0, src_out_us: 1, gain_db: stat(0), pan: stat(0), fade_in_us: 0, fade_out_us: 0, mute: false, role: 'music' }
    expect(deriveTrackKindLabel(track([layer('a', audio)]))).toBe('Audio')
  })
  it('an empty track is "Video"', () => {
    expect(deriveTrackKindLabel(track([]))).toBe('Video')
  })
})

describe('markerColorHint / mediaLabel', () => {
  it('markerColorHint formats #rrggbb', () => {
    expect(markerColorHint({ r: 0, g: 128, b: 255, a: 255 })).toBe('#0080ff')
  })
  it('mediaLabel falls back to the path basename when label is null', () => {
    expect(mediaLabel({ path_abs: 'media/clip.bin', label: null } as MediaItem)).toBe('clip.bin')
  })
  it('mediaLabel prefers an explicit label', () => {
    expect(mediaLabel({ path_abs: 'media/clip.bin', label: 'My Clip' } as MediaItem)).toBe('My Clip')
  })
})

// A one-second window into the middle of a source, so a src_us can sit before
// it, inside it, on its exclusive end, and past it. The clip itself runs
// [0, 1 s) on the timeline (`layer()`).
const clipParams = { kind: 'VideoClip', media: 'm', src_in_us: 1_000_000, src_out_us: 2_000_000,
  transform: xf(), opacity: stat(1), speed: 1, flip_h: false, flip_v: false,
  fade_in_us: 0, fade_out_us: 0, crop: null } as unknown as LayerParams
const comp = (layers: Layer[]) => ({ ...root(mkProject()), tracks: [track(layers)] })
const marker = (anchor: { layer: string; src_us: number } | null): Marker =>
  ({ id: 'mk', t_us: 0, end_t_us: null, label: '', note: '', color: { r: 0, g: 0, b: 0, a: 255 }, anchor })

describe('markerHibernating', () => {
  it('a free marker never hibernates', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker(null))).toBe(false)
  })
  it('src_us inside the window is awake', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker({ layer: 'l', src_us: 1_500_000 }))).toBe(false)
  })
  it('src_in_us itself is inside — the window is closed at its start', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker({ layer: 'l', src_us: 1_000_000 }))).toBe(false)
  })
  it('src_out_us itself hibernates — the window is OPEN at its end', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker({ layer: 'l', src_us: 2_000_000 }))).toBe(true)
  })
  it('src_us trimmed off the head hibernates', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker({ layer: 'l', src_us: 500_000 }))).toBe(true)
  })
  it('an anchor naming no layer of this composition hibernates rather than reading free', () => {
    expect(markerHibernating(comp([layer('l', clipParams)]), marker({ layer: 'gone', src_us: 1_500_000 }))).toBe(true)
  })
  it('an anchor on a kind with no source window hibernates', () => {
    const colorLayer = colorParams({ r: 0, g: 0, b: 0, a: 255 }, 16, 16)
    expect(markerHibernating(comp([layer('l', colorLayer)]), marker({ layer: 'l', src_us: 0 }))).toBe(true)
  })
})

describe('markerShownEnd', () => {
  // A region opening at 0.5 s on the clip [0, 1 s), awake unless said otherwise.
  const awake = { layer: 'l', src_us: 1_500_000 }
  const region = (anchor: { layer: string; src_us: number } | null, endTUs: number | null): Marker =>
    ({ ...marker(anchor), t_us: 500_000, end_t_us: endTUs })
  const c = comp([layer('l', clipParams)])

  it('a point shows no end', () => {
    expect(markerShownEnd(c, region(awake, null))).toBeNull()
  })
  it('an awake region ending past its clip is drawn only to the clip end; the model keeps the span', () => {
    const m = region(awake, 1_800_000)
    expect(markerShownEnd(c, m)).toBe(1_000_000)
    expect(m.end_t_us).toBe(1_800_000)
  })
  it('an awake region inside its clip is shown whole', () => {
    expect(markerShownEnd(c, region(awake, 900_000))).toBe(900_000)
  })
  it('a free region is shown whole past every clip — it describes the timeline, not a clip', () => {
    expect(markerShownEnd(c, region(null, 1_800_000))).toBe(1_800_000)
  })
  it('a hibernating region is left as stored — it is painted nowhere', () => {
    expect(markerShownEnd(c, region({ layer: 'l', src_us: 500_000 }, 1_800_000))).toBe(1_800_000)
  })
  it('a clip end snapped onto the region start is no cut — a zero-length region would read as a point', () => {
    expect(markerShownEnd(c, { ...region(awake, 1_800_000), t_us: 1_000_000 })).toBe(1_800_000)
  })
})

describe('marker projection work', () => {
  it('resolves all anchors in linear work and preserves region and hibernation semantics', () => {
    const LAYERS = 100
    /** The summary of `markers` markers anchored to the last of LAYERS layers, counting layer id reads. */
    const summarized = (markers: number) => {
      const p = mkProject()
      const c = root(p)
      let idReads = 0
      const layers = Array.from({ length: LAYERS }, (_, i) => {
        const l = layer(`layer-${i}`, clipParams)
        Object.defineProperty(l, 'id', { enumerable: true, get: () => { idReads++; return `layer-${i}` } })
        return l
      })
      c.tracks = [track(layers)]
      c.markers = Array.from({ length: markers }, (_, i) => ({
        ...marker({ layer: `layer-${LAYERS - 1}`, src_us: i % 2 === 0 ? 1_500_000 : 2_000_000 }),
        id: `marker-${i}`, t_us: 500_000, end_t_us: 1_800_000,
      }))
      const history = { cursor: 0, len: 1, can_undo: false, can_redo: false, holds_layer_anywhere: true }
      const projected = buildProjectSummary(p, history, NEVER).compositions[c.id].markers
      return { c, projected, idReads }
    }
    const one = summarized(1)
    const { c, projected, idReads } = summarized(100)
    // Count entity reads, not machine-dependent elapsed time: anchors resolve
    // through one index, so more markers read no more ids.
    expect(idReads).toBe(one.idReads)
    for (let i = 0; i < projected.length; i++) {
      expect(projected[i].hibernating).toBe(i % 2 !== 0)
      expect(projected[i].end_t_us).toBe(i % 2 === 0 ? 1_000_000 : 1_800_000)
      expect(c.markers[i].end_t_us).toBe(1_800_000)
    }
  })
})

describe('layerParamsView Text arm (mirror text_view_tests)', () => {
  it('carries font/weight/italic/align/anchor/outline/shadow', () => {
    const tp: LayerParams = {
      kind: 'Text', content: 'hi',
      font: { family: 'Liberation Sans', size_px: 54, weight: 700, italic: true },
      color: stat({ r: 255, g: 255, b: 255, a: 255 }), align: 'Center',
      transform: { ...xf(), anchor_x: { mode: 'Static', value: 0.5 }, anchor_y: { mode: 'Static', value: 1.0 } }, opacity: stat(1),
      shadow: { color: { r: 0, g: 0, b: 0, a: 255 }, offset_x: 2, offset_y: 2, blur: 2 },
      outline: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 3 },
      intro: null, outro: null,
      box_w: null, box_h: null, valign: 'Middle', line_height: 0, letter_spacing: 0, graphic_role: null,
    }
    const v = layerParamsView(tp, {})
    expect(v.kind).toBe('Text')
    if (v.kind !== 'Text') throw new Error('unreachable')
    expect([v.font_family, v.font_size_px, v.weight, v.italic]).toEqual(['Liberation Sans', 54, 700, true])
    expect([v.anchor_x, v.anchor_y]).toEqual([stat(0.5), stat(1.0)])
    expect(v.align).toBe('Center')
    expect([v.scale_x, v.scale_y, v.rotation_deg]).toEqual([stat(1), stat(1), stat(0)])
    expect(v.outline).not.toBeNull()
    expect(v.shadow).not.toBeNull()
  })

  it('forwards the layout box, both nulls included', () => {
    // Which box fields are set IS the resize mode, so this projection is the
    // one place a dropped field would read as a different mode downstream —
    // Fixed arriving as Auto width wraps and places the block differently.
    const tp = (box: { box_w: number | null; box_h: number | null }): LayerParams => ({
      kind: 'Text', ...textParamsLite(), ...box, valign: 'Bottom', line_height: 72, letter_spacing: 4,
    })
    const fixed = layerParamsView(tp({ box_w: 640, box_h: 300 }), {})
    if (fixed.kind !== 'Text') throw new Error('unreachable')
    expect([fixed.box_w, fixed.box_h]).toEqual([640, 300])
    expect([fixed.valign, fixed.line_height, fixed.letter_spacing]).toEqual(['Bottom', 72, 4])

    const auto = layerParamsView(tp({ box_w: null, box_h: null }), {})
    if (auto.kind !== 'Text') throw new Error('unreachable')
    expect([auto.box_w, auto.box_h]).toEqual([null, null])
  })
})

describe('layerParamsView carries the transform anchor on every visual kind', () => {
  // The renderer pivots rotation and flip on `anchor_x`/`anchor_y`
  // (render/anchorPivot.ts). Absent on the wire, it falls back to the 0.5
  // default — correct-looking, but it would silently ignore a real per-layer
  // anchor. This gates the projection, so a discrepancy in a running app can
  // only be a stale main process, never missing code.
  //
  // The pair projects as WHOLE TRACKS, not resolved scalars: the anchor is
  // keyframeable, and resolving it here would strand the inspector's stopwatch
  // and the timeline's anchor lanes with nothing to read.
  const cases: Array<[string, LayerParams]> = [
    ['VideoClip', { kind: 'VideoClip', media: 'm', src_in_us: 0, src_out_us: 1, transform: { ...xf(), anchor_x: { mode: 'Static', value: 0.25 }, anchor_y: { mode: 'Static', value: 0.75 } }, opacity: stat(1), speed: 1, flip_h: false, flip_v: false, fade_in_us: 0, fade_out_us: 0, crop: null } as unknown as LayerParams],
    ['ImageOverlay', { kind: 'ImageOverlay', media: 'm', transform: { ...xf(), anchor_x: { mode: 'Static', value: 0.25 }, anchor_y: { mode: 'Static', value: 0.75 } }, opacity: stat(1), fade_in_us: 0, fade_out_us: 0 } as unknown as LayerParams],
    ['Motif', { kind: 'Motif', motif_id: 'countdown', props: {}, src_in_us: 0, transform: { ...xf(), anchor_x: { mode: 'Static', value: 0.25 }, anchor_y: { mode: 'Static', value: 0.75 } }, opacity: stat(1) } as unknown as LayerParams],
  ]
  for (const [kind, params] of cases) {
    it(`${kind} view exposes anchor_x/anchor_y`, () => {
      const v = layerParamsView(params, {}) as unknown as { anchor_x: Animated<number>; anchor_y: Animated<number> }
      expect([v.anchor_x, v.anchor_y]).toEqual([stat(0.25), stat(0.75)])
    })

    // A publication's difference stops at these references (ADR 0157). A copy
    // here would make every commit read every keyframe.
    it(`${kind} view hands its tracks over by reference`, () => {
      const v = layerParamsView(params, {}) as unknown as Record<string, unknown>
      const source = params as unknown as { transform: ReturnType<typeof xf>; opacity: Animated<number> }
      expect(v.opacity).toBe(source.opacity)
      expect(v.rotation_deg).toBe(source.transform.rotation_deg)
      expect(v.scale_x).toBe(source.transform.scale_x)
      expect(v.x).toBe((source.transform.position as { x: Animated<number> }).x)
    })
  }
})

// No pool file is there.
const NEVER = (): MediaFiles => ({ source: 'missing', quick_proxy: false, full_proxy: false, conform: false })

describe('buildProjectSummary (mirror commands/mod.rs:322 build_project_summary)', () => {
  it('blank project: counts, composition, canonical roles, history', () => {
    const gen = seededGen()
    const initial = blankProject(gen, 'demo')
    const actor = createActor({ initial, idGen: gen, clock: () => '<TS>' })
    const s = buildProjectSummary(actor.snapshot(), actor.historyStatus(), NEVER)
    expect(s.name).toBe('demo')
    expect([s.track_count, s.layer_count]).toEqual([2, 0]) // A-roll + B-roll, no layers
    expect(Object.keys(s.compositions)).toEqual([s.root_id])
    const r = s.compositions[s.root_id]!
    // fps_locked false on a blank project: nothing in the stack has ever held a layer.
    expect(r).toMatchObject({ id: s.root_id, label: null, width: 1920, height: 1080, fps_num: 30, fps_den: 1, duration_us: 0, duration_pinned: false, fps_locked: false })
    expect(s.audio_roles.map((r) => r.role)).toEqual(['dialogue', 'music', 'sfx', 'voiceover']) // ALL order
    expect(s.audio_roles[0]).toEqual({ role: 'dialogue', gain_db: 0, muted: false, solo: false }) // defaults filled
    expect([s.history.cursor, s.history.len, s.history.can_undo, s.history.can_redo]).toEqual([0, 1, false, false])
    expect(s.history.lock_reason).toBeUndefined() // skip_serializing_if=Option::is_none → absent
    expect([s.media, r.markers, r.transitions, r.links]).toEqual([[], [], [], []])
  })
  /// The settings panel disables its rate control off this one flag, so it has to
  /// carry the HISTORY-scoped truth, not just "are there layers right now".
  it('fps_locked follows the stored history, not the live layer count', () => {
    const gen = seededGen()
    const initial = blankProject(gen, 'lock')
    const actor = createActor({ initial, idGen: gen, clock: () => '<TS>' })
    const added = actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    const locked = buildProjectSummary(actor.snapshot(), actor.historyStatus(), NEVER)
    expect(locked.compositions[locked.root_id]!.fps_locked).toBe(true)

    // Delete it: the timeline is empty again, but undo still reaches the layer.
    expect(actor.dispatch('delete_layers', { layers: [added.ok ? added.value : ''] }).ok).toBe(true)
    const s = buildProjectSummary(actor.snapshot(), actor.historyStatus(), NEVER)
    expect(s.layer_count).toBe(0)
    expect(s.compositions[s.root_id]!.fps_locked).toBe(true)
  })

  it('a built project: track kind, layer kind/color_hint, media sorted desc + label', () => {
    const gen = seededGen()
    const initial = blankProject(gen, 'demo')
    const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen: gen, clock: () => '<TS>' })
    actor.dispatch('add_media', { id: '00000000-0000-0000-0000-0000000000aa', kind: 'Video', duration_us: 5_000_000 })
    actor.dispatch('add_media', { id: '00000000-0000-0000-0000-0000000000bb', kind: 'Audio', duration_us: 3_000_000 })
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    const s = buildProjectSummary(actor.snapshot(), actor.historyStatus(), NEVER)
    expect(s.media.map((m) => m.id)).toEqual([ // descending by id string
      '00000000-0000-0000-0000-0000000000bb', '00000000-0000-0000-0000-0000000000aa',
    ])
    expect(s.media[0]).toMatchObject({ label: 'clip.bin', kind: 'Audio', available: false, decode_route: { route: 'bypass' } })
    expect(s.media.map((m) => m.duration_us)).toEqual([3_000_000, 5_000_000])
    expect(s.media[0].changed).toBeUndefined()
    // A file that is there but holds other bytes is unavailable, and says why.
    const changed = buildProjectSummary(actor.snapshot(), actor.historyStatus(),
      (m) => ({ ...NEVER(), source: m.id.endsWith('bb') ? 'changed' : 'present' }))
    expect(changed.media.map((m) => [m.available, m.changed ?? false])).toEqual([[false, true], [true, false]])
    const t0 = s.compositions[s.root_id]!.tracks[0]!
    expect(t0.kind).toBe('Video')
    expect(t0.layers[0]!.kind).toBe('Color')
    expect(t0.layers[0]!.color_hint).toBe('#ff0000') // default add_layer color is red (255,0,0)
    expect(s.layer_count).toBe(1)
  })
  it('track roles emit kebab wire form (ARoll→a-roll, BRoll→b-roll)', () => {
    // blankProject reserves two role-stamped tracks, ARoll and BRoll. Neither
    // stores a label — the role IS the name, resolved renderer-side.
    const gen = seededGen()
    const initial = blankProject(gen, 'demo')
    const actor = createActor({ initial, idGen: gen, clock: () => '<TS>' })
    const s = buildProjectSummary(actor.snapshot(), actor.historyStatus(), NEVER)
    expect(s.compositions[s.root_id]!.tracks.map((t) => t.role)).toEqual(['a-roll', 'b-roll'])
  })
})

// minimal Text params for the color-hint test above
function textParamsLite(): Omit<Extract<LayerParams, { kind: 'Text' }>, 'kind'> {
  return {
    content: '', font: { family: 'f', size_px: 10, weight: 400, italic: false },
    color: stat({ r: 0, g: 0, b: 0, a: 255 }), align: 'Center', transform: xf(), opacity: stat(1),
    shadow: null, outline: null, intro: null, outro: null,
    box_w: null, box_h: null, valign: 'Middle', line_height: 0, letter_spacing: 0, graphic_role: null,
  }
}

describe('buildProjectSummary carries every composition', () => {
  const HISTORY = { cursor: 0, len: 1, can_undo: false, can_redo: false, holds_layer_anywhere: false }
  it('the root entry of a Grouped project is the flat summary plus the lane its reference lives on', () => {
    const gen = seededGen()
    const p = blankProject(gen, 'shim')
    applyAddLayer(p, gen, root(p).tracks[0].id, colorParams({ r: 1, g: 2, b: 3, a: 255 }, 16, 9), 0, 1_000_000)
    const before = buildProjectSummary(p, HISTORY, NEVER)
    const flatRoot = JSON.stringify(before.compositions[before.root_id])
    const { p: grouped, groupId, refLayerId } = withGroup(p, gen, (g, view) => applyAddLayer(view, gen, g.tracks[0].id, colorParams({ r: 9, g: 9, b: 9, a: 255 }, 16, 9), 0, 1_000_000))
    grouped.compositions[groupId].label = 'Lower third'
    const s = buildProjectSummary(grouped, HISTORY, NEVER)
    expect(s.root_id).toBe(before.root_id)
    expect(Object.keys(s.compositions).sort()).toEqual([s.root_id, groupId].sort())
    // Drop the fresh lane the Group's reference lives on: byte for byte, the rest IS the root entry from before.
    const r = s.compositions[s.root_id]!
    const withoutRefLane = { ...r, tracks: r.tracks.filter((t) => !t.layers.some((l) => l.id === refLayerId)) }
    expect(JSON.stringify(withoutRefLane)).toBe(flatRoot)
    // The reference projects as a view carrying the Group's label.
    const ref = r.tracks.flatMap((t) => t.layers).find((l) => l.id === refLayerId)!
    expect(ref.kind).toBe('CompositionRef')
    expect(ref.params).toMatchObject({ kind: 'CompositionRef', composition_id: groupId, composition_label: 'Lower third', src_in_us: 0, src_out_us: 1_000_000, scale_linked: true })
  })

  it('a Group entry carries its own timeline, label and duration', () => {
    const { p, groupId, innerId, innerTrackId } = groupedProject()
    p.compositions[groupId].label = 'Title card'
    const s = buildProjectSummary(p, HISTORY, NEVER)
    const g = s.compositions[groupId]!
    expect(g).toMatchObject({ id: groupId, label: 'Title card', duration_us: 1_000_000, duration_pinned: false })
    // The ordinal rides along even on a LABELLED Group: it is what the renderer
    // falls back to the moment the label is cleared.
    expect([g.ordinal, s.compositions[s.root_id]!.ordinal]).toEqual([1, 0])
    expect(g.tracks.map((t) => t.id)).toContain(innerTrackId)
    expect(g.tracks.flatMap((t) => t.layers).map((l) => l.id)).toEqual([innerId])
    // The root never lists the Group's layers, only the reference.
    expect(s.compositions[s.root_id]!.tracks.flatMap((t) => t.layers).map((l) => l.id)).not.toContain(innerId)
  })

  it('track_count and layer_count span every composition', () => {
    const { p, groupId } = groupedProject()
    const s = buildProjectSummary(p, HISTORY, NEVER)
    const perComp = Object.values(s.compositions)
    expect(s.track_count).toBe(perComp.reduce((n, c) => n + c.tracks.length, 0))
    expect(s.layer_count).toBe(perComp.reduce((n, c) => n + c.tracks.reduce((m, t) => m + t.layers.length, 0), 0))
    // Root: A + B roll + the reference lane (1 layer); Group: A + B roll (1 layer).
    expect(s.compositions[s.root_id]!.tracks.length + s.compositions[groupId]!.tracks.length).toBe(s.track_count)
    expect(s.layer_count).toBe(2)
  })

  it('fps_locked is one project-wide answer repeated on every entry', () => {
    const { p } = groupedProject()
    const s = buildProjectSummary(p, { ...HISTORY, holds_layer_anywhere: true }, NEVER)
    expect(Object.values(s.compositions).map((c) => c.fps_locked)).toEqual([true, true])
  })
})

describe('Motif view media_keys', () => {
  it('names the picture each media prop resolves to, and is absent without one', async () => {
    const { motifLayerParams } = await import('./mutations/motif')
    const pool = { img: { kind: 'Image', file_hash_blake3: 'h1' }, vid: { kind: 'Video', file_hash_blake3: 'h2' } } as unknown as Parameters<typeof layerParamsView>[1]
    const view = (props: Record<string, unknown>) => layerParamsView(motifLayerParams('clipping-sticker', props, [600, 600], null), pool) as { media_keys?: Record<string, string> }
    expect(view({ photo: 'img', back: 'vid@40000', label: 'hi' }).media_keys).toEqual({ photo: 'h1', back: 'h2@40000' })
    expect(view({ photo: '', label: 'gone' })).not.toHaveProperty('media_keys')
  })
})

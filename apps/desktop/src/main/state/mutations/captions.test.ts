import { describe, it, expect } from 'vitest'
import { cueToTextParams, applyAddCaptionTrack, applyRestyleCaptions, type Cue, type CueStyle } from './captions'
import { seededGen } from '../ids'
import { DEFAULT_CAPTION_FONT_FAMILY } from '../../../shared/fonts'
import { blankProject } from '../model'
import type { TextParams } from '../model'
import { group, groupedProject, root } from '../__tests__/fixtures/project'

const cue = (style: CueStyle = {}): Cue => ({ start_us: 0, end_us: 1, text: 'hi', style })

/** The anchor pair as plain numbers. `\an` import always writes Static, so a
 *  Keyframed track here means the layout path grew an animation it shouldn't
 *  have — fail loudly rather than silently reading the first key. Twin of
 *  `static_anchor` in subtitles/layout.rs. */
const staticAnchor = (p: TextParams): [number, number] => {
  const { anchor_x: ax, anchor_y: ay } = p.transform
  if (ax.mode !== 'Static' || ay.mode !== 'Static') throw new Error('static anchor expected')
  return [ax.value, ay.value]
}

describe('cueToTextParams (mirror subtitles/layout.rs)', () => {
  it('styleless cue → bottom-center default look', () => {
    const p = cueToTextParams(cue(), 1920, 1080)
    expect(p.font.family).toBe(DEFAULT_CAPTION_FONT_FAMILY)
    expect(p.font.size_px).toBe(54) // round(1080 * 0.05)
    expect(p.outline).not.toBeNull()
    // No shadow on a styleless cue: the outline is the legibility device, and a
    // shadow nobody asked for was a black smear no inspector field could remove.
    expect(p.shadow).toBeNull()
    expect(staticAnchor(p)).toEqual([0.5, 1.0]) // an2 bottom-center
    expect(p.transform.position.x).toEqual({ mode: 'Static', value: 960 }) // w/2
    expect((p.transform.position.y as { value: number }).value).toBeCloseTo(1080 - 1080 * 0.08, 5) // h - 8%
    expect(p.align).toBe('Center')
    // Nullability IS the resize mode, so (set, null) is Auto height: the cue
    // wraps inside the safe area — the defect a machine transcript's single
    // unbroken line hits — and never shrinks, so two cues of one file cannot end
    // up at different sizes. 1920 less SAFE_AREA_MARGIN per side is 1612.8, which
    // rounds to a whole pixel because the box lays glyphs out — see BOX_PRECISION.
    expect(p.box_w).toBe(1613)
    expect(p.box_h).toBeNull()
    expect([p.valign, p.line_height, p.letter_spacing]).toEqual(['Middle', 0, 0])
    // Caption identity is the caption track, never a graphic role.
    expect(p.graphic_role).toBeNull()
  })
  it('wrap width tracks the composition, not a hardcoded 1920', () => {
    expect(cueToTextParams(cue(), 640, 360).box_w).toBe(538) // round(640 * 0.84)
  })
  it('an8 → top-center anchors top', () => {
    expect(staticAnchor(cueToTextParams(cue({ align: 8 }), 1920, 1080))).toEqual([0.5, 0.0])
  })
  it('an1 → bottom-left, Left align', () => {
    const p = cueToTextParams(cue({ align: 1 }), 1920, 1080)
    expect(staticAnchor(p)).toEqual([0.0, 1.0])
    expect(p.align).toBe('Left')
  })
  it('explicit pos overrides the computed base position', () => {
    const p = cueToTextParams(cue({ align: 5, pos: [100, 200] }), 1920, 1080)
    expect([p.transform.position.x, p.transform.position.y]).toEqual([{ mode: 'Static', value: 100 }, { mode: 'Static', value: 200 }])
  })
  // The box wraps; it never relocates. An ASS cue carrying both \an and an
  // explicit \pos keeps its 9-grid alignment and its absolute position, and gets
  // the same wrap width as a positionless cue.
  it('an + explicit pos survive the box', () => {
    const p = cueToTextParams(cue({ align: 1, pos: [100, 200] }), 1920, 1080)
    expect(staticAnchor(p)).toEqual([0.0, 1.0])
    expect([p.transform.position.x, p.transform.position.y]).toEqual([{ mode: 'Static', value: 100 }, { mode: 'Static', value: 200 }])
    expect(p.align).toBe('Left')
    expect([p.box_w, p.box_h]).toEqual([1613, null])
  })

  // The layout arithmetic is the only place in the app where a POSITION is
  // computed rather than authored, so it is the only place that can put digits
  // nobody chose into the store — at scale, since one import writes a layer per
  // cue. Twin: `subtitles/layout.rs` rounds at the same point; these two tests and
  // their Rust namesakes ARE the guard, since the differential corpus supplies
  // explicit style values and never reaches this arithmetic.
  it('layout positions land on the authored precision, not the margin arithmetic', () => {
    // 1081 - 1081 * 0.08 = 994.52, a hundredth of a pixel. The standard heights
    // happen to come out clean (1080 → 993.6), which is exactly why an unrounded
    // path could ship unnoticed.
    const p = cueToTextParams(cue(), 1920, 1081)
    expect((p.transform.position.y as { value: number }).value).toBe(994.5)
  })

  it('an explicit \\pos is rounded like any other authored position', () => {
    const p = cueToTextParams(cue({ align: 1, pos: [100.373737, 200.06] }), 1920, 1080)
    expect([p.transform.position.x, p.transform.position.y]).toEqual([
      { mode: 'Static', value: 100.4 },
      { mode: 'Static', value: 200.1 },
    ])
  })
  it('explicit clean style: bold/italic + size/outline', () => {
    const p = cueToTextParams(cue({ size_px: 54, bold: true, italic: true, outline_px: 3, shadow_px: 2 }), 1920, 1080)
    expect([p.font.size_px, p.font.weight, p.font.italic]).toEqual([54, 700, true])
    expect((p.outline as { width: number }).width).toBe(3)
    expect((p.shadow as { blur: number }).blur).toBe(2)
  })
  // The ASS `Shadow` field is honoured both ways: a depth becomes the offset, and
  // an explicit 0 stays none instead of being lifted to the 1 px floor — an author
  // who turned the shadow off must not get one anyway. Twin of
  // `ass_shadow_zero_is_none_and_a_depth_keeps_its_floor` in subtitles/layout.rs.
  it('ASS Shadow: 0 means no shadow; a positive depth keeps its 1 px floor', () => {
    expect(cueToTextParams(cue({ shadow_px: 0 }), 1920, 1080).shadow).toBeNull()
    expect(cueToTextParams(cue({ shadow_px: 0.5 }), 1920, 1080).shadow).toEqual({ color: { r: 0, g: 0, b: 0, a: 255 }, offset_x: 1, offset_y: 1, blur: 1 })
  })
})

const CLEAN: CueStyle = { size_px: 54, outline_px: 3, shadow_px: 2 } // explicit ⇒ no f32 multiply

describe('applyAddCaptionTrack', () => {
  // blankProject consumes #1 A-roll, #2 B-roll, #3 project (no actor/History here).
  function blank() { const gen = seededGen(); return { p: blankProject(gen, 'c'), gen } }
  it('one cue → a Caption track appended after B-roll with one Text layer, returns the primary id', () => {
    const { p, gen } = blank()
    const tid = applyAddCaptionTrack(p, gen, [{ start_us: 0, end_us: 1_000_000, text: 'a', style: CLEAN }], 1920, 1080, 'Captions')
    expect(tid).toBe('00000000-0000-0000-0000-000000000005') // track id #5 (Track::new first), layer #6
    expect(root(p).tracks.map((t) => t.id).slice(2)).toEqual([tid]) // appended after [A, B]
    const ct = root(p).tracks[2]
    expect([ct.role, ct.label, ct.removable, ct.transient]).toEqual(['Caption', 'Captions', true, false])
    expect(ct.layers).toHaveLength(1)
    expect(ct.layers[0].params.kind).toBe('Text')
  })
  it('two overlapping cues open two lanes; a third non-overlapping cue reuses lane 1', () => {
    const { p, gen } = blank()
    applyAddCaptionTrack(p, gen, [
      { start_us: 0, end_us: 2_000_000, text: 'a', style: CLEAN },        // lane1: end 2s
      { start_us: 1_000_000, end_us: 3_000_000, text: 'b', style: CLEAN }, // overlaps lane1 (2s>1s) → lane2
      { start_us: 2_000_000, end_us: 3_000_000, text: 'c', style: CLEAN }, // lane1 end 2s <= 2s → reuse lane1
    ], 1920, 1080, null)
    const caps = root(p).tracks.filter((t) => t.role === 'Caption')
    expect(caps).toHaveLength(2)
    expect(caps[0].layers.map((l) => (l.params as { content: string }).content)).toEqual(['a', 'c'])
    expect(caps[1].layers.map((l) => (l.params as { content: string }).content)).toEqual(['b'])
  })
  // ADR 0026. The candidates are the composition's caption tracks, not only the
  // lanes this call opens: a second transcription of the same timeline lands on
  // the caption track already there wherever that track has room.
  it('packs into an existing caption track with room instead of opening a new one, and returns it', () => {
    const { p, gen } = blank()
    const existing = applyAddCaptionTrack(p, gen, [{ start_us: 0, end_us: 2_000_000, text: 'a', style: CLEAN }], 1920, 1080, 'Captions')
    const tid = applyAddCaptionTrack(p, gen, [
      { start_us: 2_000_000, end_us: 3_000_000, text: 'b', style: CLEAN }, // touches a's end: free
      { start_us: 5_000_000, end_us: 6_000_000, text: 'c', style: CLEAN },
    ], 1920, 1080, 'Captions')
    expect(tid).toBe(existing)
    const caps = root(p).tracks.filter((t) => t.role === 'Caption')
    expect(caps).toHaveLength(1)
    expect(caps[0].layers.map((l) => (l.params as { content: string }).content)).toEqual(['a', 'b', 'c'])
  })
  it('a cue that collides with the existing track opens a new lane; the next one that fits goes back', () => {
    const { p, gen } = blank()
    const existing = applyAddCaptionTrack(p, gen, [{ start_us: 0, end_us: 2_000_000, text: 'a', style: CLEAN }], 1920, 1080, null)
    const tid = applyAddCaptionTrack(p, gen, [
      { start_us: 1_000_000, end_us: 3_000_000, text: 'b', style: CLEAN }, // overlaps a → new lane
      { start_us: 3_000_000, end_us: 4_000_000, text: 'c', style: CLEAN }, // existing track free again
    ], 1920, 1080, null)
    const caps = root(p).tracks.filter((t) => t.role === 'Caption')
    expect(caps).toHaveLength(2)
    expect(caps[0].id).toBe(existing)
    expect(caps[0].layers.map((l) => (l.params as { content: string }).content)).toEqual(['a', 'c'])
    expect(caps[1].layers.map((l) => (l.params as { content: string }).content)).toEqual(['b'])
    // The first cue landed on the new lane, so that is the track reported.
    expect(tid).toBe(caps[1].id)
  })
  // The `pickFreeOverlayTrack` rule: a locked lane must not receive content any
  // more than it may lose it.
  it('never packs into a locked caption track', () => {
    const { p, gen } = blank()
    const existing = applyAddCaptionTrack(p, gen, [{ start_us: 0, end_us: 1_000_000, text: 'a', style: CLEAN }], 1920, 1080, null)
    root(p).tracks.find((t) => t.id === existing)!.locked = true
    const tid = applyAddCaptionTrack(p, gen, [{ start_us: 5_000_000, end_us: 6_000_000, text: 'b', style: CLEAN }], 1920, 1080, null)
    expect(tid).not.toBe(existing)
    expect(root(p).tracks.filter((t) => t.role === 'Caption')).toHaveLength(2)
    expect(root(p).tracks.find((t) => t.id === existing)!.layers).toHaveLength(1)
  })
  // Scope: only the target composition's caption tracks are candidates. A Group's
  // captions never spill into the root's caption track, however much room it has.
  it('considers only the target composition`s caption tracks', () => {
    const { p, idGen, groupId } = groupedProject()
    const rootCaptions = applyAddCaptionTrack(p, idGen, [{ start_us: 0, end_us: 1_000_000, text: 'root', style: CLEAN }], 1920, 1080, null)
    const inGroup = applyAddCaptionTrack(p, idGen, [{ start_us: 5_000_000, end_us: 6_000_000, text: 'group', style: CLEAN }], 1920, 1080, null, groupId)
    expect(inGroup).not.toBe(rootCaptions)
    expect(group(p, groupId).tracks.some((t) => t.id === inGroup && t.role === 'Caption')).toBe(true)
    expect(root(p).tracks.find((t) => t.id === rootCaptions)!.layers).toHaveLength(1)
  })
  it('empty cues → one empty Caption track (raw-contract safety net)', () => {
    const { p, gen } = blank()
    const tid = applyAddCaptionTrack(p, gen, [], 1920, 1080, 'X')
    expect(root(p).tracks[2].id).toBe(tid)
    expect([root(p).tracks[2].role, root(p).tracks[2].layers.length]).toEqual(['Caption', 0])
  })
})

describe('applyRestyleCaptions (project-wide)', () => {
  // Two overlapping cues lane-pack into TWO caption tracks — the cross-track
  // corpus the project-wide restyle must cover in one pass.
  function twoLaneProject() {
    const gen = seededGen(); const p = blankProject(gen, 'c')
    applyAddCaptionTrack(p, gen, [
      { start_us: 0, end_us: 2_000_000, text: 'a', style: CLEAN },        // lane1
      { start_us: 1_000_000, end_us: 3_000_000, text: 'b', style: CLEAN }, // lane2 (overlaps)
    ], 1920, 1080, null)
    return p
  }

  it('patches Text layers on EVERY caption-role track, not just the first', () => {
    const p = twoLaneProject()
    const caps = root(p).tracks.filter((t) => t.role === 'Caption')
    expect(caps).toHaveLength(2)
    applyRestyleCaptions(p, { font_family: 'Arial', font_size_px: 72, outline_width: 4 })
    for (const track of caps) {
      for (const layer of track.layers) {
        const tp = layer.params as TextParams
        expect([tp.font.family, tp.font.size_px]).toEqual(['Arial', 72])
        // outline_width keeps the existing outline color (BLACK from the seed).
        expect(tp.outline).toEqual({ color: { r: 0, g: 0, b: 0, a: 255 }, width: 4 })
      }
    }
  })

  // Zero is "no outline", stored as null — the same absent style the Text tool
  // writes — and not a zero-width stroke object the renderer would still gate on.
  // Turning it back on with no colour to keep falls back to black, the default
  // caption outline colour.
  it('outline_width 0 removes the outline on every cue; a later width brings it back in black', () => {
    const p = twoLaneProject()
    const layers = () => root(p).tracks.filter((t) => t.role === 'Caption').flatMap((t) => t.layers)
    applyRestyleCaptions(p, { outline_width: 0 })
    for (const layer of layers()) expect((layer.params as TextParams).outline).toBeNull()
    applyRestyleCaptions(p, { outline_width: 2 })
    for (const layer of layers()) {
      expect((layer.params as TextParams).outline).toEqual({ color: { r: 0, g: 0, b: 0, a: 255 }, width: 2 })
    }
  })

  it('leaves non-caption tracks untouched', () => {
    const p = twoLaneProject()
    // A-roll is a non-caption track from blankProject; give it a Text layer.
    const aRoll = root(p).tracks.find((t) => t.role === 'ARoll')!
    aRoll.layers.push({
      id: 'x', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false,
      metadata: {},
      params: cueToTextParams({ start_us: 0, end_us: 1, text: 'not a caption', style: CLEAN }, 1920, 1080),
      effects: [],
    })
    const before = (aRoll.layers[0].params as TextParams).font.size_px
    applyRestyleCaptions(p, { font_size_px: 99 })
    expect((aRoll.layers[0].params as TextParams).font.size_px).toBe(before)
  })

  it('no-op when the project has zero caption tracks: restyles nothing and writes nothing', () => {
    const gen = seededGen(); const p = blankProject(gen, 'c')
    expect(root(p).tracks.some((t) => t.role === 'Caption')).toBe(false)
    // A title on a non-caption track is the layer a stray restyle would reach.
    root(p).tracks[0].layers.push({
      id: 'title', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false,
      metadata: {},
      params: cueToTextParams({ start_us: 0, end_us: 1, text: 'a title', style: CLEAN }, 1920, 1080),
      effects: [],
    })
    const before = structuredClone(p)
    expect(applyRestyleCaptions(p, { font_size_px: 60 })).toBe(0)
    expect(p).toEqual(before)
  })
})

describe('captions inside a Group', () => {
  it('applyAddCaptionTrack opens its lanes in composition_id; applyRestyleCaptions reaches them', () => {
    const { p, idGen, groupId } = groupedProject()
    const rootTracks = root(p).tracks.length
    const t = applyAddCaptionTrack(p, idGen, [{ start_us: 0, end_us: 1_000_000, text: 'hi' }], 1920, 1080, null, groupId)
    const g = group(p, groupId)
    expect(g.tracks.at(-1)!).toMatchObject({ id: t, role: 'Caption' })
    expect(root(p).tracks).toHaveLength(rootTracks)
    applyRestyleCaptions(p, { font_size_px: 60 })
    expect((g.tracks.at(-1)!.layers[0].params as TextParams).font.size_px).toBe(60)
  })
})

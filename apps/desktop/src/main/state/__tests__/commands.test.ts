// apps/desktop/src/main/state/__tests__/commands.test.ts
// Unit tests for production param builders in commands.ts.
import { describe, it, expect, vi } from 'vitest'
import { prodColorParams, prodTextParams, prodMediaLayer, resolveDurationUs, pickFreeOverlayTrack, PRODUCTION_OPS, parseMechanical } from '../commands'
import type { LayerParams, Project, Composition } from '../model'
import { createActor } from '../actor'
import { blankProject, SCHEMA_VERSION } from '../model'
import { seededGen } from '../ids'
import { textParamsDefault } from '../mutations/add'
import { DEFAULT_CAPTION_FONT_FAMILY } from '../../../shared/fonts'
import { staticPosition } from '../../../shared/position'
import { DEFAULT_IMAGE_DURATION_US, FALLBACK_MEDIA_DURATION_US } from '../../../shared/tuning'
import { root } from './fixtures/project'
import { addEffect, updateEffect, moveEffect, removeEffect } from '../../../renderer/ipc'

const invoke = vi.fn()
vi.mock('@/bridge/ipc', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('@/bridge/events', () => ({ listen: vi.fn() }))

// ── PRODUCTION_OPS coverage assertion ────────────────────────────────────────
// Every channel the router sends to `command` must have an arm there: a member
// without one reaches the renderer as an unsupported-op refusal.
describe('PRODUCTION_OPS', () => {
  const unsupported = (actor: ReturnType<typeof createActor>, channel: string): boolean => {
    try {
      const r = actor.command(channel, {})
      return !r.ok && /unsupported production op/.test(JSON.stringify(r.error))
    } catch (error) {
      return /unsupported production op/.test(String(error))
    }
  }

  it('has an actor command arm for every channel it holds', () => {
    const idGen = seededGen()
    const actor = createActor({ initial: blankProject(idGen, 'ops'), idGen })
    expect(unsupported(actor, 'not_a_production_op')).toBe(true)
    for (const channel of PRODUCTION_OPS) expect(unsupported(actor, channel), channel).toBe(false)
  })
})

// The renderer's effect wrappers and main's command table are two halves of
// one wire: what the wrappers send must be what `command` reads.
describe('the renderer effect wrappers drive main\'s effect ops', () => {
  it('add, update, move (0 = first) and remove reach the layer\'s effect chain', async () => {
    const idGen = seededGen()
    const actor = createActor({ initial: blankProject(idGen, 'fx'), idGen })
    const added = actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    const layerId = added.value as string
    invoke.mockImplementation(async (channel: string, args: Record<string, unknown>) => {
      const r = actor.command(channel, args)
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return r.value
    })
    const chain = () => root(actor.snapshot()).tracks[0].layers.find((l) => l.id === layerId)!.effects
    const blur = await addEffect(layerId, 'blur')
    const brightness = await addEffect(layerId, 'brightness')
    expect(chain().map((e) => [e.id, e.kind])).toEqual([[blur, 'blur'], [brightness, 'brightness']])
    await updateEffect(layerId, blur, { enabled: false })
    expect(chain().find((e) => e.id === blur)!.enabled).toBe(false)
    await moveEffect(layerId, brightness, 0)
    expect(chain().map((e) => e.id)).toEqual([brightness, blur])
    await removeEffect(layerId, blur)
    expect(chain().map((e) => e.id)).toEqual([brightness])
  })
})

describe('parseMechanical restack_layer', () => {
  it('preserves track addressing for an empty reference lane', () => {
    expect(parseMechanical('restack_layer', { layerId: 'layer-1', anchorTrackId: 'track-2', position: 'below' })).toEqual({
      op: 'restack_layer', args: { layer: 'layer-1', anchor_track: 'track-2', position: 'below' },
    })
  })
  it('maps the renderer wire args onto the anchored op unchanged', () => {
    expect(
      parseMechanical('restack_layer', {
        layerId: 'layer-1', anchorLayerId: 'layer-2', position: 'above',
      }),
    ).toEqual({
      op: 'restack_layer',
      args: { layer: 'layer-1', anchor: 'layer-2', position: 'above' },
    })
  })
})

// The one hop neither the mutation's tests nor the actor's reach: the renderer
// hands `moveLayersToNewTrack` an `anchor` OBJECT so half a landing cannot be
// written, and this is where that pair is flattened onto the wire. A typo in
// either snake_case name would leave every other test in this repo green and
// silently turn every raise back into a verbatim one.
describe('parseMechanical move_layers_to_new_track', () => {
  it('flattens the drop strip landing onto the wire', () => {
    expect(
      parseMechanical('move_layers_to_new_track', {
        layerIds: ['layer-1', 'layer-2'], anchorLayerId: 'layer-1', anchorTStartUs: 33_333,
      }),
    ).toEqual({
      op: 'move_layers_to_new_track',
      args: { layers: ['layer-1', 'layer-2'], anchor_layer_id: 'layer-1', t_start_us: 33_333 },
    })
  })
  it('sends both halves null for the raise that names no time', () => {
    expect(parseMechanical('move_layers_to_new_track', { layerIds: ['layer-1'] })).toEqual({
      op: 'move_layers_to_new_track',
      args: { layers: ['layer-1'], anchor_layer_id: null, t_start_us: null },
    })
  })
})

describe('parseMechanical media removal', () => {
  it('maps the guarded and forced renderer paths to remove_media', () => {
    expect(parseMechanical('remove_media', { mediaId: 'media-1' })).toEqual({
      op: 'remove_media',
      args: { media: 'media-1', force: false },
    })
    expect(parseMechanical('remove_media', { mediaId: 'media-1', force: true })).toEqual({
      op: 'remove_media',
      args: { media: 'media-1', force: true },
    })
  })
})

// ── transition channels: camelCase wire args → actor op args ────────────────
// Pure mechanical renaming; kind/direction pass through untouched (the actor's
// parseTransitionKind owns pairing validation — Crossfade rejects a direction,
// Wipe/Slide require one).
describe('parseMechanical transitions', () => {
  it('add_transition maps from/to/duration and passes kind+direction through', () => {
    expect(
      parseMechanical('add_transition', {
        fromLayerId: 'from-1', toLayerId: 'to-1', durationUs: 1_000_000,
        kind: 'Wipe', direction: 'left',
      }),
    ).toEqual({
      op: 'add_transition',
      args: { from: 'from-1', to: 'to-1', duration_us: 1_000_000, kind: 'Wipe', direction: 'left', placement: undefined, audio: undefined },
    })
  })

  it('add_transition leaves an omitted direction undefined (Crossfade case)', () => {
    const mech = parseMechanical('add_transition', {
      fromLayerId: 'from-1', toLayerId: 'to-1', durationUs: 500_000, kind: 'Crossfade',
    })
    expect(mech?.args.direction).toBeUndefined()
    expect(mech?.args.kind).toBe('Crossfade')
  })

  it('passes audio policy and placement to add_transition', () => {
    const cmd = parseMechanical('add_transition', { fromLayerId: 'a', toLayerId: 'b', durationUs: 1_000_000, placement: 'extend', audio: 'none' })
    expect(cmd?.args).toMatchObject({ placement: 'extend', audio: 'none' })
  })

  it('update_transition maps transitionId and passes the optional trio through', () => {
    expect(
      parseMechanical('update_transition', {
        transitionId: 'tr-1', durationUs: 750_000, kind: 'Slide', direction: 'up',
      }),
    ).toEqual({
      op: 'update_transition',
      args: { transition: 'tr-1', duration_us: 750_000, kind: 'Slide', direction: 'up' },
    })
    const durationOnly = parseMechanical('update_transition', { transitionId: 'tr-1', durationUs: 250_000 })
    expect(durationOnly?.args).toEqual({ transition: 'tr-1', duration_us: 250_000, kind: undefined, direction: undefined })
  })

  it('update_transition forwards extendedUs as extended_us (pure renaming, same as duration_us)', () => {
    const withExt = parseMechanical('update_transition', { transitionId: 'tr-1', extendedUs: 250_000 })
    expect(withExt?.args.extended_us).toBe(250_000)
    // A wrapper that never set extendedUs must reach the actor as absent, not
    // 0 — absent is what keeps the routing sanctity-preferring (D5).
    const without = parseMechanical('update_transition', { transitionId: 'tr-1', durationUs: 250_000 })
    expect(without?.args.extended_us).toBeUndefined()
  })

  it('remove_transition maps transitionId', () => {
    expect(parseMechanical('remove_transition', { transitionId: 'tr-1' })).toEqual({
      op: 'remove_transition',
      args: { transition: 'tr-1' },
    })
  })
})

// ── prodColorParams ───────────────────────────────────────────────────────
describe('prodColorParams', () => {
  it('defaults to BLACK + composition size', () => {
    const p = prodColorParams({}, { width: 1920, height: 1080 })
    expect(p).toMatchObject({
      kind: 'Color',
      color: { mode: 'Static', value: { r: 0, g: 0, b: 0, a: 255 } },
      width: 1920,
      height: 1080,
    })
  })

  it('passes through explicit color', () => {
    const p = prodColorParams({ color: { r: 255, g: 0, b: 0, a: 255 } }, { width: 1920, height: 1080 })
    expect(p).toMatchObject({ color: { mode: 'Static', value: { r: 255, g: 0, b: 0, a: 255 } } })
  })

  it('passes through explicit width/height', () => {
    const p = prodColorParams({ width: 1280, height: 720 }, { width: 1920, height: 1080 })
    expect(p).toMatchObject({ width: 1280, height: 720 })
  })
})

// ── prodTextParams ────────────────────────────────────────────────────────
describe('prodTextParams', () => {
  const COMP = { width: 1920, height: 1080 }
  it('defaults to the bundled family at 72, centred in the frame, content="Text"', () => {
    const p = prodTextParams({}, COMP) as Extract<ReturnType<typeof prodTextParams>, { kind: 'Text' }>
    expect(p.kind).toBe('Text')
    expect(p.content).toBe('Text')
    expect(p.font).toEqual({ family: DEFAULT_CAPTION_FONT_FAMILY, size_px: 72, weight: 400, italic: false })
    expect(p.color).toEqual({ mode: 'Static', value: { r: 255, g: 255, b: 255, a: 255 } })
    expect(p.align).toBe('Center')
    // x/y are the ANCHOR point for Text, so half the composition plus the 0.5
    // default anchor is the layer centred; a 0/0 default would leave three
    // quarters of it off-canvas at the top-left corner.
    expect([p.transform.position.x, p.transform.position.y]).toEqual([{ mode: 'Static', value: 960 }, { mode: 'Static', value: 540 }])
    expect([p.box_w, p.box_h, p.valign]).toEqual([null, null, 'Middle'])
  })

  it('passes through explicit content', () => {
    const p = prodTextParams({ content: 'Hello World' }, COMP) as Extract<ReturnType<typeof prodTextParams>, { kind: 'Text' }>
    expect(p.content).toBe('Hello World')
  })

  // One factory, or the bundled-font determinism guarantee stops holding: a
  // local default here can name a family the renderer does not ship. This pins
  // that with no app preference the wire arm retains the bundled default.
  it('is textParamsDefault with the content arg read off the wire', () => {
    expect(prodTextParams({ content: 'x' }, COMP)).toEqual(textParamsDefault('x', COMP))
    expect(prodTextParams({}, COMP)).toEqual(textParamsDefault('Text', COMP))
  })

  // The Text tool's one divergence from the factory: where the layer lands.
  // `x`/`y` are the anchor point (ADR 0049), so the factory's centred anchor
  // puts the text centred ON the point — and nothing else about the params may
  // move, or a tool-made layer and a menu-made one would be two kinds of text.
  it('places the layer at x/y and changes nothing else', () => {
    const placed = prodTextParams({ x: 100, y: 200 }, COMP) as Extract<LayerParams, { kind: 'Text' }>
    const base = textParamsDefault('Text', COMP)
    expect(placed.transform.position).toEqual(staticPosition(100, 200))
    expect({ ...placed, transform: { ...placed.transform, position: base.transform.position } }).toEqual(base)
  })

  // Half a point is refused at the boundary, not paired with a guessed axis —
  // ADR 0049's `(null, set)` rule for the box, applied to the position. The
  // named field is the MISSING one, which is what the caller has to supply.
  it('refuses x without y and y without x, naming the missing axis', () => {
    expect(() => prodTextParams({ x: 100 }, COMP)).toThrow(/x and y must be given together/)
    expect(() => prodTextParams({ y: 100 }, COMP)).toThrow(/x and y must be given together/)
    const gen = seededGen()
    const a = createActor({ initial: blankProject(gen, 'half'), idGen: gen, clock: () => '<TS>' })
    const r = a.command('add_text_layer', { tStartUs: 0, x: 100 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatchObject({ error: 'InvalidArgument', field: 'y' })
    const s = a.command('add_text_layer', { tStartUs: 0, y: 100 })
    expect(s.ok).toBe(false)
    if (!s.ok) expect(s.error).toMatchObject({ error: 'InvalidArgument', field: 'x' })
    expect(root(a.snapshot()).tracks.flatMap((t) => t.layers)).toEqual([])
  })

  // Unclamped: a title that starts partly out of frame is a legitimate thing
  // to author, and the boundary is not where composition policy lives.
  it('does not clamp the point to the frame', () => {
    const p = prodTextParams({ x: -50, y: 5000 }, COMP) as Extract<LayerParams, { kind: 'Text' }>
    expect(p.transform.position).toEqual(staticPosition(-50, 5000))
  })
})

// ── resolveDurationUs ─────────────────────────────────────────────────────
describe('resolveDurationUs', () => {
  it('defaults to 5s', () => {
    expect(resolveDurationUs(undefined)).toBe(5_000_000)
  })
  it('passes through explicit value above floor', () => {
    expect(resolveDurationUs(2_000_000)).toBe(2_000_000)
  })
  it('enforces 100ms floor', () => {
    expect(resolveDurationUs(0)).toBe(100_000)
    expect(resolveDurationUs(50_000)).toBe(100_000)
  })
})

// ── prodMediaLayer ────────────────────────────────────────────────────────
function makeProject(overrides?: Partial<Project> & { tracks?: Composition['tracks'] }): Project {
  const { tracks, ...projectOverrides } = overrides ?? {}
  const rootComp: Composition = {
    id: 'root', label: null, ordinal: 0, width: 1920, height: 1080, fps: { num: 30, den: 1 }, duration_us: 0,
    duration_pinned: false, sample_rate: 48000, channels: 2, color_space: 'Bt709',
    background: { r: 0, g: 0, b: 0, a: 255 },
    tracks: tracks ?? [], markers: [], transitions: [], links: [],
  }
  const base: Project = {
    schema_version: SCHEMA_VERSION, project_id: 'proj',
    metadata: { name: 'test', created_at: '', modified_at: '', description: null },
    compositions: { root: rootComp }, root_id: 'root', next_group_ordinal: 1,
    media_pool: {}, audio_roles: {},
    settings: { preview_width: 1280, preview_height: 720, autosave_interval_secs: 60,
      history_capacity: 200, auto_pair_audio_on_import: true,
      prefer_proxies: false, proxy_overrides: {}, shot_review: null, pause_review: null, excluded_fonts: [] },
    motifs: {},
    ...projectOverrides,
  }
  return base
}

describe('prodMediaLayer', () => {
  it('video: durationUs = media duration', () => {
    const p = makeProject({ media_pool: { 'vid': { id: 'vid', label: null, path_abs: '', path_rel: null,
      kind: 'Video', metadata: { duration_us: 5_000_000, video: null, audio: null, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r = prodMediaLayer({ mediaId: 'vid' }, p)
    expect(r.durationUs).toBe(5_000_000)
    expect(r.params.kind).toBe('VideoClip')
  })

  it('video: takes the fallback span when duration_us is null', () => {
    const p = makeProject({ media_pool: { 'vid': { id: 'vid', label: null, path_abs: '', path_rel: null,
      kind: 'Video', metadata: { duration_us: null, video: null, audio: null, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r = prodMediaLayer({ mediaId: 'vid' }, p)
    expect(r.durationUs).toBe(FALLBACK_MEDIA_DURATION_US)
  })

  it('audio: role=music in params', () => {
    const p = makeProject({ media_pool: { 'aud': { id: 'aud', label: null, path_abs: '', path_rel: null,
      kind: 'Audio', metadata: { duration_us: 3_000_000, video: null, audio: null, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r = prodMediaLayer({ mediaId: 'aud' }, p)
    expect(r.params.kind).toBe('Audio')
    if (r.params.kind === 'Audio') expect(r.params.role).toBe('music')
  })

  it('image: a still takes the default image span', () => {
    const p = makeProject({ media_pool: { 'img': { id: 'img', label: null, path_abs: '', path_rel: null,
      kind: 'Image', metadata: { duration_us: null, video: null, audio: null, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r = prodMediaLayer({ mediaId: 'img' }, p)
    expect(r.params.kind).toBe('ImageOverlay')
    expect(r.durationUs).toBe(DEFAULT_IMAGE_DURATION_US)
  })
})

// ── pickFreeOverlayTrack ──────────────────────────────────────────────────
describe('pickFreeOverlayTrack', () => {
  it('returns null when no non-reserved tracks', () => {
    const p = makeProject({ tracks: [
      { id: 'a', label: null, enabled: true, locked: false, muted: false, solo: false,
        removable: false, role: 'ARoll', transient: false, height_px: 64, layers: [] },
    ] })
    expect(pickFreeOverlayTrack(root(p), 0, 5_000_000)).toBeNull()
  })

  it('returns last non-reserved track with no overlap', () => {
    const p = makeProject({ tracks: [
      { id: 'a', label: null, enabled: true, locked: false, muted: false, solo: false,
        removable: false, role: 'ARoll', transient: false, height_px: 64, layers: [] },
      { id: 't1', label: 'T1', enabled: true, locked: false, muted: false, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
    ] })
    expect(pickFreeOverlayTrack(root(p), 0, 5_000_000)).toBe('t1')
  })

  it('a locked lane is never a candidate — every caller PLACES content on the pick', () => {
    const p = makeProject({ tracks: [
      { id: 'a', label: null, enabled: true, locked: false, muted: false, solo: false,
        removable: false, role: 'ARoll', transient: false, height_px: 64, layers: [] },
      { id: 'open', label: 'Open', enabled: true, locked: false, muted: false, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
      { id: 'shut', label: 'Shut', enabled: true, locked: true, muted: false, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
    ] })
    // 'shut' wins the reverse scan on position but is locked → 'open' is picked.
    expect(pickFreeOverlayTrack(root(p), 0, 5_000_000)).toBe('open')
  })

  it('a disabled or muted lane is never a candidate — content placed there would stop playing or go silent', () => {
    const p = makeProject({ tracks: [
      { id: 'a', label: null, enabled: true, locked: false, muted: false, solo: false,
        removable: false, role: 'ARoll', transient: false, height_px: 64, layers: [] },
      { id: 'on', label: 'On', enabled: true, locked: false, muted: false, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
      { id: 'quiet', label: 'Quiet', enabled: true, locked: false, muted: true, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
      { id: 'off', label: 'Off', enabled: false, locked: false, muted: false, solo: false,
        removable: true, role: null, transient: false, height_px: 64, layers: [] },
    ] })
    expect(pickFreeOverlayTrack(root(p), 0, 5_000_000)).toBe('on')
  })
})

// ── place_recording ─────────────────────
describe('place_recording', () => {
  const mediaId = '22222222-2222-2222-2222-222222222222'
  function recorded(kind: 'Video' | 'Audio', withAudio: boolean) {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'take')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_media', { id: mediaId, kind, duration_us: 3_000_000, with_audio: withAudio })
    return actor
  }

  it('puts a video and its sound, linked, on one fresh top track in one undo step', () => {
    const actor = recorded('Video', true)
    const before = actor.snapshot()
    const tracksBefore = root(before).tracks.map((t) => t.id)
    const len = actor.historyStatus().len
    const r = actor.command('place_recording', { compositionId: before.root_id, mediaId, tStartUs: 2_000_000 })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(actor.historyStatus().len, 'one history entry').toBe(len + 1)
    expect(actor.historyView(1).ops[0]).toMatchObject({ label_key: 'history.layer.record', label_args: { name: 'clip.bin' } })

    const tracks = root(actor.snapshot()).tracks
    expect(tracks.slice(0, -1).map((t) => t.id), 'the existing tracks are untouched').toEqual(tracksBefore)
    const top = tracks[tracks.length - 1]!
    expect(tracksBefore).not.toContain(top.id)
    expect(top.layers.map((l) => [l.params.kind, l.t_start_us, l.t_end_us]).sort()).toEqual([
      ['Audio', 2_000_000, 5_000_000], ['VideoClip', 2_000_000, 5_000_000],
    ])
    expect(r.ok && r.value, 'names the clip and the track it spawned').toEqual({
      layerId: top.layers.find((l) => l.params.kind === 'VideoClip')!.id, trackId: top.id,
    })
    expect(root(actor.snapshot()).links.filter((g) => top.layers.every((l) => g.members.includes(l.id)))).toHaveLength(1)

    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks.map((t) => t.id), 'undo takes the track with the clip').toEqual(tracksBefore)
    expect(actor.snapshot().media_pool[mediaId], 'undo leaves the file in the media pool').toBeDefined()
  })

  it('puts a sound-only take on a fresh track alone', () => {
    const actor = recorded('Audio', false)
    const r = actor.command('place_recording', { compositionId: actor.snapshot().root_id, mediaId, tStartUs: 0 })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const top = root(actor.snapshot()).tracks.at(-1)!
    expect(top.layers.map((l) => l.params.kind)).toEqual(['Audio'])
  })

  it('trims the head by srcInUs: the clip and its sound start that far into the take and end with it', () => {
    const actor = recorded('Video', true)
    const r = actor.command('place_recording', { compositionId: actor.snapshot().root_id, mediaId, tStartUs: 0, srcInUs: 500_000 })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const top = root(actor.snapshot()).tracks.at(-1)!
    for (const layer of top.layers) {
      expect(layer.params).toMatchObject({ src_in_us: 500_000, src_out_us: 3_000_000 })
      expect([layer.t_start_us, layer.t_end_us]).toEqual([0, 2_500_000])
    }
  })

  it('refuses a head trim that leaves nothing of the take, and records nothing', () => {
    const actor = recorded('Audio', false)
    const len = actor.historyStatus().len
    for (const srcInUs of [3_000_000, -1, 0.5]) {
      const r = actor.command('place_recording', { compositionId: actor.snapshot().root_id, mediaId, tStartUs: 0, srcInUs })
      expect(r.ok, String(srcInUs)).toBe(false)
    }
    expect(actor.historyStatus().len).toBe(len)
  })

  it('refuses a composition that is gone, and records nothing', () => {
    const actor = recorded('Video', true)
    const len = actor.historyStatus().len
    const r = actor.command('place_recording', { compositionId: '33333333-3333-3333-3333-333333333333', mediaId, tStartUs: 0 })
    expect(r.ok).toBe(false)
    expect(actor.historyStatus().len).toBe(len)
  })
})

// ── add_media_layer auto-pair ─────────────────────
describe('add_media_layer auto-pair', () => {
  function makeActorWithMedia(withAudio: boolean, autoPairSetting = true) {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'test')
    // Override setting if needed (blankProject defaults auto_pair_audio_on_import: true)
    if (!autoPairSetting) initial.settings.auto_pair_audio_on_import = false
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    // Use a fixed media id separate from idGen chain; template produces audio block when withAudio=true
    const mediaId = '11111111-1111-1111-1111-111111111111' as const
    actor.dispatch('add_media', { id: mediaId, kind: 'Video', duration_us: 4_000_000, with_audio: withAudio })
    return { actor, mediaId, aRollId: root(initial).tracks[0].id }
  }

  it('video+audio: track has a VideoClip and Audio(role=dialogue) layer at same span', () => {
    const { actor, mediaId, aRollId } = makeActorWithMedia(true)
    const r = actor.command('add_media_layer', { trackId: aRollId, mediaId, tStartUs: 0 })
    expect(r.ok).toBe(true)
    const snap = actor.snapshot()
    const track = root(snap).tracks.find((t) => t.id === aRollId)!
    expect(track.layers).toHaveLength(2)
    const vid = track.layers.find((l) => l.params.kind === 'VideoClip')!
    const aud = track.layers.find((l) => l.params.kind === 'Audio')!
    expect(vid).toBeDefined()
    expect(aud).toBeDefined()
    // Both layers span the full media duration
    expect(vid.t_start_us).toBe(0)
    expect(vid.t_end_us).toBe(4_000_000)
    expect(aud.t_start_us).toBe(0)
    expect(aud.t_end_us).toBe(4_000_000)
    // Paired audio has role=dialogue (kebab-case)
    if (aud.params.kind === 'Audio') expect(aud.params.role).toBe('dialogue')
  })

  it('video+audio: exactly one link contains both the video and audio layer ids', () => {
    const { actor, mediaId, aRollId } = makeActorWithMedia(true)
    const r = actor.command('add_media_layer', { trackId: aRollId, mediaId, tStartUs: 0 })
    expect(r.ok).toBe(true)
    const snap = actor.snapshot()
    const track = root(snap).tracks.find((t) => t.id === aRollId)!
    const vidId = track.layers.find((l) => l.params.kind === 'VideoClip')!.id
    const audId = track.layers.find((l) => l.params.kind === 'Audio')!.id
    // links_create([videoId, audioId]) produces exactly one link with both members
    const links = root(snap).links.filter((g) => g.members.includes(vidId) && g.members.includes(audId))
    expect(links).toHaveLength(1)
    // snapshot is immer-frozen: spread before sorting to avoid mutation error
    expect([...links[0].members].sort()).toEqual([vidId, audId].sort())
  })

  it('video-only media (no audio): no pair, single layer, no link', () => {
    const { actor, mediaId, aRollId } = makeActorWithMedia(false)
    const r = actor.command('add_media_layer', { trackId: aRollId, mediaId, tStartUs: 0 })
    expect(r.ok).toBe(true)
    const snap = actor.snapshot()
    const track = root(snap).tracks.find((t) => t.id === aRollId)!
    expect(track.layers).toHaveLength(1)
    expect(track.layers[0].params.kind).toBe('VideoClip')
    expect(root(snap).links).toHaveLength(0)
  })

  it('auto_pair_audio_on_import=false: no pair even when media has audio', () => {
    const { actor, mediaId, aRollId } = makeActorWithMedia(true, false)
    const r = actor.command('add_media_layer', { trackId: aRollId, mediaId, tStartUs: 0 })
    expect(r.ok).toBe(true)
    const snap = actor.snapshot()
    const track = root(snap).tracks.find((t) => t.id === aRollId)!
    expect(track.layers).toHaveLength(1)
    expect(root(snap).links).toHaveLength(0)
  })

  it('prodMediaLayer: autoPairAudio is non-null only when media has audio and setting on', () => {
    // Video with audio metadata + setting on → autoPairAudio populated
    const p1 = makeProject({ media_pool: { 'vid': { id: 'vid', label: null, path_abs: '', path_rel: null,
      kind: 'Video', metadata: { duration_us: 4_000_000, video: null,
        audio: { sample_rate: 0, channels: 0, codec: '' }, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r1 = prodMediaLayer({ mediaId: 'vid' }, p1)
    expect(r1.autoPairAudio).not.toBeNull()
    if (r1.autoPairAudio && r1.autoPairAudio.kind === 'Audio') {
      expect(r1.autoPairAudio.role).toBe('dialogue')
    }

    // Video without audio metadata → autoPairAudio null
    const p2 = makeProject({ media_pool: { 'vid': { id: 'vid', label: null, path_abs: '', path_rel: null,
      kind: 'Video', metadata: { duration_us: 4_000_000, video: null, audio: null, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } } })
    const r2 = prodMediaLayer({ mediaId: 'vid' }, p2)
    expect(r2.autoPairAudio).toBeNull()

    // Video with audio but setting off → autoPairAudio null
    const p3 = makeProject({ media_pool: { 'vid': { id: 'vid', label: null, path_abs: '', path_rel: null,
      kind: 'Video', metadata: { duration_us: 4_000_000, video: null,
        audio: { sample_rate: 0, channels: 0, codec: '' }, container_format: null },
      file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '',
      decode_route: { route: 'bypass' }, conform_path: null,
      waveform_path: null, thumbnails_dir: null } },
      settings: { preview_width: 1280, preview_height: 720, autosave_interval_secs: 60,
        history_capacity: 200, auto_pair_audio_on_import: false,
        prefer_proxies: false, proxy_overrides: {}, shot_review: null, pause_review: null, excluded_fonts: [] } })
    const r3 = prodMediaLayer({ mediaId: 'vid' }, p3)
    expect(r3.autoPairAudio).toBeNull()
  })
})

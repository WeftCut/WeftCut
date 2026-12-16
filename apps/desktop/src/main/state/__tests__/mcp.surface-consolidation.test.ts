// apps/desktop/src/main/state/__tests__/mcp.surface-consolidation.test.ts
// The one-verb-per-resource pass (ADR 0074): three keyframe tools became
// `update_keyframe`, three link tools became `update_link`, the duration unpin
// became `update_composition { duration_us: null }`, the reads gained a
// tool-shaped fallback (`read_project`), and an Image no longer has to invent a
// source window for `add_layers` video.
//
// What is pinned is what the merged descriptions promise and a caller cannot
// see from the schema: ONE commit per call, the order the aspects apply in,
// the refusal of an empty update, and that the fallback read serves exactly
// what the resource serves.
import { describe, it, expect } from 'vitest'
import { FPS_OPTIONS } from '../../../shared/newProject'
import { createActor } from '../actor'
import { seededGen } from '../ids'
import { blankProject, type Project } from '../model'
import { mediaItemTemplate } from '../mutations/media'
import { root } from './fixtures/project'

const IMAGE = '00000000-0000-0000-0000-0000000000c1'
const VIDEO = '00000000-0000-0000-0000-0000000000c2'
const NOWHERE = '00000000-0000-7000-8000-000000000009'

function actorWithPool() {
  const gen = seededGen()
  const p: Project = blankProject(gen, 'consolidation')
  p.media_pool[IMAGE] = mediaItemTemplate(IMAGE, 'Image', null)
  p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 20_000_000)
  return createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
}
type Actor = ReturnType<typeof actorWithPool>

function call(a: Actor, tool: string, args: Record<string, unknown> = {}) {
  return a.mcpCall(tool, JSON.stringify(args))
}
function text(r: ReturnType<Actor['mcpCall']>): string {
  expect(r.ok, r.ok ? '' : `${r.error.code}: ${r.error.message}`).toBe(true)
  if (!r.ok) throw new Error('call failed')
  return r.result.content[0].text
}
function json<T>(r: ReturnType<Actor['mcpCall']>): T { return JSON.parse(text(r)) as T }
/** One id out of a mutator's record — every write answers with the committed
 *  record, so the id is a field of it, not the whole text (`add_layers`: of
 *  its first placed layer). */
function id(r: ReturnType<Actor['mcpCall']>, key: string): string {
  const body = json<{ layers?: Array<Record<string, unknown>> } & Record<string, unknown>>(r)
  const v = (body.layers?.[0] ?? body)[key]
  expect(typeof v, `${key} in ${text(r)}`).toBe('string')
  return v as string
}
function refusal(r: ReturnType<Actor['mcpCall']>): { code: string; message: string } {
  expect(r.ok).toBe(false)
  if (r.ok) throw new Error('expected a refusal')
  return r.error
}
function aRoll(a: Actor): string { return root(a.snapshot()).tracks[0].id }
function bRoll(a: Actor): string { return root(a.snapshot()).tracks[1].id }
function threeClips(a: Actor): string[] {
  const track = aRoll(a)
  return [0, 1, 2].map((i) => id(call(a, 'add_layers', { layers: [{ track_id: track, t_start_us: i * 1_000_000, t_end_us: (i + 1) * 1_000_000, content: { kind: 'color', color: { r: 1, g: 2, b: 3, a: 255 } } }] }), 'layer_id'))
}

interface Key { id: string; t_us: number; in: { x: number; y: number; mode: string }; out: { x: number; y: number; mode: string }; continuity: string; segment: { kind: string }; preset_id?: string }
function keyedText(a: Actor): { layerId: string; keys: Key[] } {
  const layerId = id(call(a, 'add_layers', { layers: [{ track_id: bRoll(a), t_start_us: 0, t_end_us: 4_000_000, content: { kind: 'text', content: 'k' } }] }), 'layer_id')
  for (const [t, v] of [[0, 0], [2_000_000, 1]] as const)
    expect(call(a, 'set_keyframe', { layer_id: layerId, param_key: 'opacity', t_us: t, value: v }).ok).toBe(true)
  return { layerId, keys: readKeys(a, layerId) }
}
/** get_param_track's keys with the parallel ids and preset ids zipped back on. */
function readKeys(a: Actor, layerId: string): Key[] {
  const r = json<{ track: { value: Array<Omit<Key, 'id' | 'preset_id'>> }; keyframe_ids: string[]; preset_ids: Array<string | null> }>(call(a, 'get_param_track', { layer_id: layerId, param_key: 'opacity' }))
  return r.track.value.map((k, i) => ({ ...k, id: r.keyframe_ids[i]!, ...(r.preset_ids[i] === null ? {} : { preset_id: r.preset_ids[i]! }) }))
}

describe('update_keyframe', () => {
  it('applies retime, easing, a side and continuity to one key in ONE commit, in that order', () => {
    const a = actorWithPool()
    const { layerId, keys } = keyedText(a)
    const before = a.historyStatus().len
    const r = call(a, 'update_keyframe', {
      layer_id: layerId, param_key: 'opacity', keyframe_id: keys[0].id,
      t_us: 1_000_000, easing: { preset: 'ease_in_out' }, out: { x: 0.3, y: 0 }, continuity: 'Broken',
    })
    expect(r.ok, r.ok ? '' : r.error.message).toBe(true)
    expect(a.historyStatus().len).toBe(before + 1)
    const after = readKeys(a, layerId)
    const k = after.find((x) => x.id === keys[0].id)!
    expect(k.t_us).toBe(1_000_000)
    // `out` is written AFTER the easing, so the side sent wins over the preset's.
    expect(k.out).toEqual({ x: 0.3, y: 0, mode: 'Free' })
    expect(k.segment).toEqual({ kind: 'Spline' })
    expect(k.continuity).toBe('Broken')
    // The preset still landed on the NEXT key's arriving side.
    expect(after[1].in).toEqual({ x: 0.58, y: 1, mode: 'Free' })
  })

  it('bakes a named preset alone and reads its id back', () => {
    const a = actorWithPool()
    const { layerId, keys } = keyedText(a)
    expect(call(a, 'update_keyframe', { layer_id: layerId, param_key: 'opacity', keyframe_id: keys[0].id, easing: { preset: 'ease_in_out' } }).ok).toBe(true)
    expect(readKeys(a, layerId)[0].preset_id).toBe('ease_in_out')
  })

  it('refuses an update that changes nothing, before any write', () => {
    const a = actorWithPool()
    const { layerId, keys } = keyedText(a)
    const before = a.historyStatus().len
    const e = refusal(call(a, 'update_keyframe', { layer_id: layerId, param_key: 'opacity', keyframe_id: keys[0].id }))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toMatch(/at least one of t_us, easing, in, out, continuity/)
    expect(a.historyStatus().len).toBe(before)
  })
})

describe('update_link', () => {
  function linked(a: Actor) {
    const [c1, c2, c3] = threeClips(a)
    const linkId = id(call(a, 'create_link', { layer_ids: [c1, c2] }), 'link_id')
    return { c1, c2, c3, linkId }
  }
  function link(a: Actor, id: string) { return root(a.snapshot()).links.find((g) => g.id === id) }

  it('adds and removes in ONE recorded edit', () => {
    const a = actorWithPool()
    const { c1, c2, c3, linkId } = linked(a)
    const before = a.historyStatus().len
    expect(call(a, 'update_link', { link_id: linkId, add_layer_ids: [c3], remove_layer_ids: [c1] }).ok).toBe(true)
    expect(a.historyStatus().len).toBe(before + 1)
    const g = link(a, linkId)!
    expect([...g.members].sort()).toEqual([c2, c3].sort())
    expect(call(a, 'undo').ok).toBe(true)
    expect([...link(a, linkId)!.members].sort()).toEqual([c1, c2].sort())
  })

  it('dissolves the link when a removal leaves it below two members', () => {
    const a = actorWithPool()
    const { c1, linkId } = linked(a)
    expect(call(a, 'update_link', { link_id: linkId, remove_layer_ids: [c1] }).ok).toBe(true)
    expect(link(a, linkId)).toBeUndefined()
  })

  it('refuses a call that changes nothing', () => {
    const a = actorWithPool()
    const { linkId } = linked(a)
    const e = refusal(call(a, 'update_link', { link_id: linkId }))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toMatch(/at least one of add_layer_ids, remove_layer_ids —/)
  })
})

describe('update_composition { duration_us: null }', () => {
  it('unpins the duration and refits it to the layers', () => {
    const a = actorWithPool()
    threeClips(a)
    expect(call(a, 'update_composition', { patch: { duration_us: 30_000_000 } }).ok).toBe(true)
    expect(root(a.snapshot()).duration_pinned).toBe(true)
    expect(root(a.snapshot()).duration_us).toBe(30_000_000)
    expect(call(a, 'update_composition', { patch: { duration_us: null } }).ok).toBe(true)
    expect(root(a.snapshot()).duration_pinned).toBe(false)
    expect(root(a.snapshot()).duration_us).toBe(3_000_000)
  })

  it('refuses the unpin beside a canvas field, naming what to send separately', () => {
    const a = actorWithPool()
    const e = refusal(call(a, 'update_composition', { patch: { duration_us: null, width: 640 } }))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toMatch(/duration_us: null.*width/)
  })
})

describe('update_composition { fps }', () => {
  it('takes every rate the app offers, the n/1001 ones included', () => {
    for (const { num, den } of FPS_OPTIONS) {
      const a = actorWithPool()
      expect(call(a, 'update_composition', { patch: { fps: { num, den } } }).ok).toBe(true)
      expect(root(a.snapshot()).fps).toEqual({ num, den })
    }
  })

  it('refuses a rate without two whole parts above zero, and keeps the old one', () => {
    for (const fps of [{}, { num: 30 }, { num: 0, den: 1 }, { num: 29.97, den: 1 }, { num: '30', den: '1' }, null]) {
      const a = actorWithPool()
      const before = root(a.snapshot()).fps
      const e = refusal(call(a, 'update_composition', { patch: { fps } }))
      expect(e.code).toBe('invalid_params')
      expect(e.message).toMatch(/fps needs num and den/)
      expect(root(a.snapshot()).fps).toEqual(before)
    }
  })
})

describe('read_project', () => {
  it('serves the project views the resources serve, as text', () => {
    const a = actorWithPool()
    const [c1] = threeClips(a)
    const tracks = json<Array<{ track_id: string; layers: Array<{ layer_id: string }> }>>(call(a, 'read_project', { view: 'tracks' }))
    expect(tracks.map((t) => t.track_id)).toEqual(root(a.snapshot()).tracks.map((t) => t.id))
    expect(json<{ layer_id: string }>(call(a, 'read_project', { view: 'layer', id: c1 })).layer_id).toBe(c1)
    expect(json<{ ops: unknown[] }>(call(a, 'read_project', { view: 'history' })).ops.length).toBeGreaterThan(0)
    expect(json<Array<{ composition_id: string; ref_count: number }>>(call(a, 'read_project', { view: 'compositions' }))).toHaveLength(1)
    const pool = json<Record<string, { media_id: string }>>(call(a, 'read_project', { view: 'media' }))
    expect(Object.keys(pool)).toEqual(expect.arrayContaining([IMAGE, VIDEO]))
    expect(pool[VIDEO]!.media_id).toBe(VIDEO)
  })

  it('refuses an unknown view or a layer view without an id, and reports an unknown composition as not found', () => {
    const a = actorWithPool()
    expect(refusal(call(a, 'read_project', { view: 'nope' })).message).toMatch(/view must be one of/)
    expect(refusal(call(a, 'read_project', { view: 'layer' })).code).toBe('invalid_params')
    // `invalid_params`: `not_found` is the unknown-TOOL code, which the host
    // escalates to a JSON-RPC error; an unknown composition is a bad argument.
    expect(refusal(call(a, 'read_project', { view: 'tracks', composition_id: NOWHERE })).code).toBe('invalid_params')
  })

  it('refuses composition_id on a view it does not narrow, as the resource refuses ?composition=', () => {
    const a = actorWithPool()
    const rootId = a.snapshot().root_id
    for (const view of ['compositions', 'media', 'settings', 'history']) {
      const e = refusal(call(a, 'read_project', { view, composition_id: rootId }))
      expect(e.code, view).toBe('invalid_params')
      expect(e.message, view).toMatch(/takes no composition_id/)
    }
    expect(refusal(call(a, 'read_project', { view: 'current' })).message).toMatch(/view must be one of/)
  })
})

describe('add_layers source bounds', () => {
  it('an image needs no source window; a video needs its in point', () => {
    const a = actorWithPool()
    expect(call(a, 'add_layers', { layers: [{ track_id: bRoll(a), t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'image', media_id: IMAGE } }] }).ok).toBe(true)
    const e = refusal(call(a, 'add_layers', { layers: [{ track_id: aRoll(a), t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'video', media_id: VIDEO } }] }))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toMatch(/content\.src_in_us must be a number/)
  })
})

describe('set_position path nodes', () => {
  const node = (x: number) => ({ point: { x, y: 0 }, in_handle: { x: 0, y: 0 }, out_handle: { x: 0, y: 0 }, segment: 'Line', tangent_mode: 'Corner' })
  it('takes snake_case nodes and reads them back the same way', () => {
    const a = actorWithPool()
    const layerId = id(call(a, 'add_layers', { layers: [{ track_id: bRoll(a), t_start_us: 0, t_end_us: 4_000_000, content: { kind: 'text', content: 'p' } }] }), 'layer_id')
    const position = { mode: 'Path', path: { nodes: [node(0), node(100)] }, progress: { mode: 'Static', value: 0 } }
    expect(call(a, 'set_position', { layer_id: layerId, position }).ok).toBe(true)
    const back = text(call(a, 'read_project', { view: 'layer', id: layerId }))
    expect(back).toContain('"tangent_mode": "Corner"')
    expect(back).not.toMatch(/inHandle|outHandle|tangentMode/)
  })
  it('refuses the old camelCase spelling', () => {
    const a = actorWithPool()
    const layerId = id(call(a, 'add_layers', { layers: [{ track_id: bRoll(a), t_start_us: 0, t_end_us: 4_000_000, content: { kind: 'text', content: 'p' } }] }), 'layer_id')
    const old = { point: { x: 0, y: 0 }, inHandle: { x: 0, y: 0 }, outHandle: { x: 0, y: 0 }, segment: 'Line', tangentMode: 'Corner' }
    const e = refusal(call(a, 'set_position', { layer_id: layerId, position: { mode: 'Path', path: { nodes: [old, node(100)] }, progress: { mode: 'Static', value: 0 } } }))
    expect(e.message).toMatch(/tangent_mode/)
  })
})

describe('renamed tools', () => {
  it('answer under the new names and not the old', () => {
    const a = actorWithPool()
    const [c1] = threeClips(a)
    expect(call(a, 'delete_track', { track_id: NOWHERE }).ok).toBe(false) // known tool, unknown track
    for (const [tool, args] of [
      ['create_link', { layer_ids: [c1, c1] }], ['delete_link', { link_id: NOWHERE }], ['create_group', { layer_ids: [NOWHERE] }],
      ['add_group_members', { layer_ids: [NOWHERE], group_layer_id: NOWHERE }], ['ungroup_layer', { layer_id: NOWHERE }],
      ['rename_composition', { composition_id: NOWHERE, label: 'x' }], ['delete_media', { media_id: NOWHERE }],
      ['delete_effect', { layer_id: NOWHERE, effect_id: NOWHERE }], ['delete_transition', { transition_id: NOWHERE }],
      ['delete_marker', { marker_id: NOWHERE }], ['delete_keyframe', { layer_id: NOWHERE, param_key: 'opacity', keyframe_id: NOWHERE }],
    ] as const) {
      expect(refusal(call(a, tool, args as Record<string, unknown>)).code, tool).not.toBe('not_found')
    }
    for (const old of ['remove_track', 'remove_media', 'remove_effect', 'remove_transition', 'remove_marker', 'remove_keyframe',
      'links_create', 'links_dissolve', 'links_add_members', 'links_remove_members', 'links_rename',
      'groups_create', 'groups_add_members', 'groups_ungroup', 'groups_rename',
      // Spec ticket 09: merged into move_layers / shift_layers / set_layer_flags / retime_layers, no aliases.
      'move_layer', 'update_layer', 'set_layers_enabled', 'ripple_delete_gap', 'separate_audio_to_new_track',
      'set_preserve_pitch', 'set_frame_interpolation', 'get_frame_interpolation_capabilities',
      // Merged into update_keyframe and update_composition { duration_us: null } (ADR 0074).
      'retime_keyframe', 'set_keyframe_easing', 'set_keyframe_tangents', 'fit_composition_to_layers',
      // The keyframe family of five: set_param_track, update_keyframe { smooth } and translate_position.
      'clear_keyframes', 'smooth_keyframes', 'set_extrapolation', 'set_scale_linked', 'translate_path',
      // A caption look is a token edit plus restyle_to_taste.
      'restyle_captions'])
      expect(refusal(call(a, old, {})).code, old).toBe('not_found')
  })
})

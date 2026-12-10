import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentActivityService } from './activity'
import { TackError, userTackText, type TackInput } from './tacks'
import { createActor } from '../state/actor'
import { blankProject, rootComposition } from '../state/model'
import { seededGen } from '../state/ids'
import { applyAddLayer } from '../state/mutations/add'
import { mediaItemTemplate, videoClipParams } from '../state/mutations/media'
import { withGroup } from '../state/__tests__/fixtures/project'
import { AGENT_ACTIVITY_EVENT, TACK_REPLY_LIMIT, USER_TACK_LABEL_LENGTH, type AgentActivityUpdate } from '../../shared/agent-activity'

const MEDIA = '00000000-0000-0000-0000-0000000000cc'
const stops: Array<() => void> = []
afterEach(() => { stops.splice(0).forEach(stop => stop()); vi.useRealTimers() })

/** A 10 s video item placed as source [2 s, 6 s) at timeline [1 s, 5 s) on the
 *  A roll of a 30 fps root, under a real actor and activity service. */
function setup(capacity?: number) {
  const ids = seededGen()
  const p = blankProject(ids, 'tacks')
  p.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 10_000_000)
  const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0].id, videoClipParams(MEDIA, 2_000_000, 6_000_000), 1_000_000, 5_000_000)
  const actor = createActor({ initial: p, idGen: ids, clock: () => '<TS>' })
  const send = vi.fn()
  const service = new AgentActivityService(actor, send, undefined, capacity)
  service.start()
  stops.push(() => service.stop())
  const run = <T>(connection: string, fn: () => T | Promise<T>) => service.run(connection, `client-${connection}`, 'create_tacks', {}, false, fn)
  const input = (patch: Partial<TackInput> = {}): TackInput =>
    ({ label: 'Check', body: '', kind: 'note', t_us: 2_000_000, end_t_us: null, composition_id: null, ...patch })
  const create = (inputs: TackInput[], connection = 'one') => run(connection, () => service.tacks.create(inputs))
  const mcp = (name: string, args: Record<string, unknown>) => {
    const r = actor.mcpCall(name, JSON.stringify(args))
    if (!r.ok) throw new Error(r.error.message)
  }
  const view = (id: string) => service.tacks.views().find(t => t.id === id)!
  const updates = () => send.mock.calls.filter(([e]) => e === AGENT_ACTIVITY_EVENT).map(([, u]) => u as AgentActivityUpdate)
  return { actor, service, send, clip, run, input, create, mcp, view, updates, root: () => rootComposition(actor.snapshot()) }
}
const flush = () => new Promise<void>(r => queueMicrotask(r))

describe('tack records', () => {
  it('attribute each tack to the creating call, its connection and its work session', async () => {
    const s = setup()
    const session = await s.run('one', () => s.service.begin('Review pauses'))
    const [inSession] = await s.create([s.input({ label: '  Pause  ', kind: 'question', body: 'Keep it?' })])
    const [outside] = await s.create([s.input()], 'two')
    const activities = s.service.snapshot().activities.filter(a => a.tool === 'create_tacks')
    expect(s.view(inSession!)).toMatchObject({
      session_id: session.id, connection_id: 'one', client: 'client-one', activity_id: activities[1]!.id,
      kind: 'question', label: '  Pause  ', body: 'Keep it?', status: 'open',
      range: { composition_id: s.root().id, t_us: 2_000_000, end_t_us: null },
      composition_id: s.root().id, t_us: 2_000_000, end_t_us: null, outdated: false, follows: { layer_id: s.clip, src_us: 3_000_000, t_us: 2_000_000 },
    })
    expect(s.view(outside!)).toMatchObject({ session_id: null, connection_id: 'two', activity_id: activities[2]!.id })
  })

  it('refuse a create outside an MCP call', () => {
    const s = setup()
    expect(() => s.service.tacks.create([s.input()])).toThrow(TackError)
    expect(s.service.tacks.size).toBe(0)
  })

  it('validate a batch whole: one bad entry creates none, and the refusal names it', async () => {
    const s = setup()
    const bad = [s.input(), s.input({ t_us: -1 }), s.input()]
    await expect(s.create(bad)).rejects.toThrow(/tacks\[1\]\.t_us/)
    for (const [entry, pattern] of [
      [s.input({ t_us: -1 }), /tacks\[1\]\.t_us/],
      [s.input({ end_t_us: 2_000_000 }), /tacks\[1\]\.t_end_us/],
      [s.input({ composition_id: '00000000-0000-7000-8000-00000000dead' }), /CompositionNotFound|not found/],
    ] as const) await expect(s.create([s.input(), entry])).rejects.toThrow(pattern)
    expect(s.service.tacks.size).toBe(0)
  })

  it('refuse past capacity with TackLimit and never evict', async () => {
    const s = setup(3)
    const first = await s.create([s.input(), s.input()])
    const refused = await s.create([s.input(), s.input()]).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(TackError)
    expect((refused as TackError).error).toBe('TackLimit')
    expect(s.service.tacks.views().map(t => t.id)).toEqual(first)
    await s.create([s.input()])
    expect(s.service.tacks.size).toBe(3)
  })

  it('update and delete by ids (all or none) or by work session', async () => {
    const s = setup()
    const session = await s.run('one', () => s.service.begin('Batch'))
    const ours = await s.create([s.input(), s.input()])
    const [theirs] = await s.create([s.input()], 'two')
    expect(s.service.tacks.update(ours[0]!, { status: 'resolved', label: 'Done' }, 'agent')).toMatchObject({ status: 'resolved', label: 'Done', kind: 'note' })
    expect(() => s.service.tacks.delete({ tack_ids: [theirs!, '00000000-0000-7000-8000-00000000dead'] }, 'agent')).toThrow(/not found/)
    expect(s.service.tacks.size).toBe(3)
    expect(s.service.tacks.delete({ session_id: session.id }, 'agent').sort()).toEqual([...ours].sort())
    expect(s.service.tacks.views().map(t => t.id)).toEqual([theirs])
  })
})

describe('placement over one clip', () => {
  it('follows its clip through a move, keeping its length', async () => {
    const s = setup()
    const [id] = await s.create([s.input({ t_us: 2_000_000, end_t_us: 3_000_000 })])
    expect(s.view(id!)).toMatchObject({
      range: { composition_id: s.root().id, t_us: 2_000_000, end_t_us: 3_000_000 },
      composition_id: s.root().id, t_us: 2_000_000, end_t_us: 3_000_000, outdated: false, follows: { layer_id: s.clip, src_us: 3_000_000 },
    })
    s.mcp('move_layers', { layer_ids: [s.clip], t_start_us: 3_000_000, track_id: s.root().tracks[0]!.id })
    expect(s.view(id!)).toMatchObject({ t_us: 4_000_000, end_t_us: 5_000_000, outdated: false })
  })

  it('stays current through a trim outside its range, is outdated by one into it, and recovers on undo', async () => {
    const s = setup()
    const [id] = await s.create([s.input({ t_us: 2_000_000, end_t_us: 3_000_000 })])
    s.mcp('trim_layer', { layer_id: s.clip, edge: 'in', t_edge_us: 1_500_000 })
    s.mcp('trim_layer', { layer_id: s.clip, edge: 'out', t_edge_us: 4_000_000 })
    expect(s.view(id!)).toMatchObject({ t_us: 2_000_000, end_t_us: 3_000_000, outdated: false })
    s.mcp('trim_layer', { layer_id: s.clip, edge: 'in', t_edge_us: 2_500_000 })
    // Its starting frame is gone, so nothing moves it: it keeps its place.
    expect(s.view(id!)).toMatchObject({ t_us: 2_000_000, end_t_us: 3_000_000, outdated: true, follows: null })
    s.mcp('undo', {})
    expect(s.view(id!)).toMatchObject({ t_us: 2_000_000, outdated: false, follows: { layer_id: s.clip } })
  })

  it('stays current through a split inside its range, and a point on the right piece follows that piece', async () => {
    const s = setup()
    const [region, point] = await s.create([
      s.input({ t_us: 2_000_000, end_t_us: 4_000_000 }),
      s.input({ t_us: 4_000_000 }),
    ])
    s.mcp('split_layer', { layer_id: s.clip, t_cut_us: [3_000_000] })
    expect(s.view(region!)).toMatchObject({ t_us: 2_000_000, end_t_us: 4_000_000, outdated: false, follows: { layer_id: s.clip } })
    // The right piece is a new layer playing the same content.
    const right = s.root().tracks[0]!.layers.find(l => l.id !== s.clip)!.id
    expect(s.view(point!)).toMatchObject({ t_us: 4_000_000, outdated: false, follows: { layer_id: right, src_us: 5_000_000 } })
  })

  it('is outdated, in place and listed, when its clip is deleted, and current again on undo', async () => {
    const s = setup()
    const [id] = await s.create([s.input({ t_us: 2_000_000 })])
    s.mcp('delete_layers', { layer_ids: [s.clip] })
    expect(s.view(id!)).toMatchObject({ composition_id: s.root().id, t_us: 2_000_000, outdated: true, follows: null })
    s.mcp('undo', {})
    expect(s.view(id!)).toMatchObject({ t_us: 2_000_000, outdated: false })
  })

  it('lives in a Group’s composition, reads what plays inside a Group layer, and has no place once its composition is gone', async () => {
    const ids = seededGen()
    const base = blankProject(ids, 'group')
    base.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 10_000_000)
    let inner = ''
    const { p, groupId, refLayerId } = withGroup(base, ids, (g, view) => { inner = applyAddLayer(view, ids, g.tracks[0]!.id, videoClipParams(MEDIA, 0, 4_000_000), 0, 4_000_000) })
    const actor = createActor({ initial: p, idGen: ids, clock: () => '<TS>' })
    const service = new AgentActivityService(actor, vi.fn())
    service.start(); stops.push(() => service.stop())
    const create = (input: Partial<TackInput>) => service.run('c', 'c', 'create_tacks', {}, false, () => service.tacks.create([
      { label: 'x', body: '', kind: 'note', t_us: 1_000_000, end_t_us: null, composition_id: null, ...input }]))
    const [id] = await create({ composition_id: groupId })
    expect(service.tacks.views(groupId).map(t => t.id)).toEqual([id])
    expect(service.tacks.views(p.root_id)).toEqual([])
    expect(service.tacks.views()[0]).toMatchObject({ composition_id: groupId, t_us: 1_000_000, outdated: false, follows: { layer_id: inner } })
    const mcp = (name: string, args: Record<string, unknown>) => {
      const r = actor.mcpCall(name, JSON.stringify(args))
      if (!r.ok) throw new Error(r.error.message)
      return r.result.structuredContent as Record<string, unknown>
    }
    // A tack on the root over the Group layer reads what plays inside it: an
    // edit within the Group's shown stretch outdates it, one past it does not.
    const [outer] = await create({ t_us: 1_000_000, end_t_us: 2_000_000 })
    expect(service.tacks.views().find(t => t.id === outer)).toMatchObject({ outdated: false, follows: { layer_id: refLayerId } })
    mcp('trim_layer', { layer_id: inner, edge: 'out', t_edge_us: 3_000_000 })
    expect(service.tacks.views().find(t => t.id === outer)!.outdated).toBe(false)
    mcp('update_layer_params', { layer_id: inner, patch: { kind: 'VideoClip', flip_h: true } })
    expect(service.tacks.views().find(t => t.id === outer)!.outdated).toBe(true)
    mcp('undo', {}); mcp('undo', {})
    mcp('delete_layers', { layer_ids: [refLayerId] })
    expect(service.tacks.views()[0]).toMatchObject({ composition_id: groupId, outdated: false })
    expect(service.tacks.views().find(t => t.id === outer)).toMatchObject({ outdated: true, follows: null })
    mcp('delete_composition', { composition_id: groupId })
    expect(service.tacks.views()[0]).toMatchObject({ composition_id: null, t_us: null, end_t_us: null, outdated: true, follows: null })
  })
})

describe('independence from history', () => {
  it('records nothing, commits nothing and works while history is locked', async () => {
    const s = setup()
    const before = s.actor.snapshot()
    const len = s.actor.historyStatus().len
    const events = vi.fn()
    stops.push(s.actor.subscribe(events))
    s.actor.lockHistory('batch')
    const [id] = await s.create([s.input()])
    s.service.tacks.update(id!, { status: 'dismissed' }, 'agent')
    s.service.tacks.delete({ tack_ids: [id!] }, 'agent')
    expect(s.actor.snapshot()).toBe(before)
    expect(s.actor.historyStatus().len).toBe(len)
    expect(events).not.toHaveBeenCalled()
  })

  it('survives undo, redo and checkpoint restore untouched', async () => {
    const s = setup()
    const checkpoint = s.actor.checkpoint('before')
    s.mcp('add_track', { label: 'More' })
    const [id] = await s.create([s.input({ label: 'Keep me' })])
    s.mcp('undo', {}); s.mcp('redo', {})
    s.actor.restoreCheckpoint(checkpoint)
    expect(s.service.tacks.views().map(t => [t.id, t.label, t.status])).toEqual([[id, 'Keep me', 'open']])
  })
})

describe('project opening', () => {
  it('replacement clears tacks, and a call from the old opening cannot populate the new one', async () => {
    const s = setup()
    await s.create([s.input()])
    let release!: () => void
    const late = s.run('one', async () => { await new Promise<void>(r => { release = r }); return s.service.tacks.create([s.input()]) })
    s.actor.replaceState(blankProject(seededGen(), 'Next'))
    expect(s.service.tacks.views()).toEqual([])
    release()
    await expect(late).rejects.toMatchObject({ error: 'NoCurrentCall' })
    expect(s.service.snapshot().tacks).toEqual([])
  })
})

describe('delta publication', () => {
  it('publishes changed tacks and removed ids under the activity revision, and a reset', async () => {
    const s = setup()
    // `b` is over a gap: it follows nothing.
    const [a, b] = await s.create([s.input(), s.input({ t_us: 7_000_000 })])
    await flush()
    expect(s.updates().flatMap(u => u.tacks.map(t => t.id)).sort()).toEqual([a, b].sort())
    expect(s.updates().flatMap(u => u.removed_tack_ids)).toEqual([])
    const created = s.updates().at(-1)!

    // An edit that moves only the anchored tack republishes only it.
    s.mcp('move_layers', { layer_ids: [s.clip], t_start_us: 2_000_000, track_id: s.root().tracks[0]!.id })
    await flush()
    const moved = s.updates().at(-1)!
    expect(moved.from_revision).toBe(created.revision)
    expect(moved.tacks).toEqual([expect.objectContaining({ id: a, t_us: 3_000_000 })])

    s.service.tacks.delete({ tack_ids: [b!] }, 'agent')
    await flush()
    expect(s.updates().at(-1)).toMatchObject({ tacks: [], removed_tack_ids: [b] })

    s.actor.replaceState(blankProject(seededGen(), 'Next'))
    await flush()
    expect(s.updates().at(-1)).toMatchObject({ reset: true, tacks: [], removed_tack_ids: [] })
    expect(s.service.snapshot().tacks).toEqual([])
  })
})

/** Two content tracks of a 30 fps root, one 10 s media item:
 *
 *    A roll  | A 0–2 | C 2–3 | B 3–5 |  gap  | D 6–8 |
 *    B roll        | R 1–4          | S 5–7 |
 *
 *  Each clip shows its own source window, so a source instant names one place. */
function multi() {
  const ids = seededGen()
  const p = blankProject(ids, 'edges')
  p.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 10_000_000)
  const [aRoll, bRoll] = rootComposition(p).tracks
  const add = (track: string, src: number, from: number, to: number) => applyAddLayer(p, ids, track, videoClipParams(MEDIA, src, src + to - from), from, to)
  const c = {
    A: add(aRoll!.id, 0, 0, 2_000_000), C: add(aRoll!.id, 2_000_000, 2_000_000, 3_000_000), B: add(aRoll!.id, 3_000_000, 3_000_000, 5_000_000),
    D: add(aRoll!.id, 6_000_000, 6_000_000, 8_000_000), R: add(bRoll!.id, 0, 1_000_000, 4_000_000), S: add(bRoll!.id, 4_000_000, 5_000_000, 7_000_000),
  }
  const actor = createActor({ initial: p, idGen: ids, clock: () => '<TS>' })
  const service = new AgentActivityService(actor, vi.fn())
  service.start()
  stops.push(() => service.stop())
  const tack = async (t_us: number, end_t_us: number | null = null) => (await service.run('one', 'client-one', 'create_tacks', {}, false, () =>
    service.tacks.create([{ label: 'x', body: '', kind: 'note', t_us, end_t_us, composition_id: null }])))[0]!
  const mcp = (name: string, args: Record<string, unknown>) => {
    const r = actor.mcpCall(name, JSON.stringify(args))
    if (!r.ok) throw new Error(r.error.message)
  }
  const view = (id: string) => service.tacks.views().find(t => t.id === id)!
  const follows = (id: string) => view(id).follows?.layer_id ?? null
  return { actor, service, c, tack, mcp, view, follows }
}

describe('following', () => {
  it('follows the first covered layer in track order, and nothing over a gap', async () => {
    const m = multi()
    expect(m.follows(await m.tack(1_000_000, 4_000_000))).toBe(m.c.A)
    // D on the first track starts later in the range than S, and still comes first.
    expect(m.follows(await m.tack(5_500_000, 6_500_000))).toBe(m.c.D)
    expect(m.follows(await m.tack(5_500_000))).toBe(m.c.S)
    const gap = await m.tack(8_500_000, 9_000_000)
    expect(m.view(gap)).toMatchObject({ range: { composition_id: m.actor.snapshot().root_id, t_us: 8_500_000, end_t_us: 9_000_000 }, follows: null })
  })

  it('follows a layer with no source window by its offset into it', async () => {
    const m = multi()
    const root = () => m.actor.snapshot().compositions[m.actor.snapshot().root_id]!
    const r = m.actor.mcpCall('add_layers', JSON.stringify({ layers: [{ track_id: root().tracks[0]!.id, t_start_us: 9_000_000, t_end_us: 11_000_000, content: { kind: 'color', color: { r: 0, g: 0, b: 0, a: 255 } } }] }))
    if (!r.ok) throw new Error(r.error.message)
    const color = (r.result.structuredContent as { layers: Array<{ layer_id: string }> }).layers[0]!.layer_id
    const id = await m.tack(9_500_000, 10_500_000)
    expect(m.view(id).follows).toEqual({ layer_id: color, t_us: 9_500_000 })
    m.mcp('delete_layers', { layer_ids: [m.c.C], ripple: true })
    expect(m.view(id)).toMatchObject({ t_us: 8_500_000, end_t_us: 9_500_000, outdated: false })
    m.mcp('trim_layer', { layer_id: color, edge: 'out', t_edge_us: 9_000_000 })
    expect(m.view(id)).toMatchObject({ t_us: 8_500_000, outdated: true, follows: { layer_id: color } })
  })

  it('moves with a ripple upstream that carries every track, unchanged in length and current', async () => {
    const m = multi()
    const id = await m.tack(6_500_000, 7_500_000)
    m.mcp('delete_layers', { layer_ids: [m.c.C], ripple: true })
    expect(m.view(id)).toMatchObject({ t_us: 5_500_000, end_t_us: 6_500_000, outdated: false, follows: { layer_id: m.c.D, t_us: 5_500_000 } })
  })

  it('is outdated by a ripple that slides one track under another inside its range', async () => {
    const m = multi()
    // R on the B roll starts before the hole and stays; B moves in under it.
    const id = await m.tack(3_500_000, 4_500_000)
    m.mcp('delete_layers', { layer_ids: [m.c.C], ripple: true })
    expect(m.view(id)).toMatchObject({ t_us: 2_500_000, end_t_us: 3_500_000, outdated: true })
  })

  it('falls back to the next covered clip when the first is lost', async () => {
    const m = multi()
    const id = await m.tack(1_000_000, 4_000_000)
    m.mcp('delete_layers', { layer_ids: [m.c.A] })
    expect(m.view(id)).toMatchObject({ t_us: 1_000_000, end_t_us: 4_000_000, outdated: true, follows: { layer_id: m.c.C } })
  })
})

describe('outdated', () => {
  it('reads what plays in the range: deleting the clip between its two gap ends outdates it', async () => {
    const s = setup()
    // The clip plays [1 s, 5 s); the tack's ends both sit over gaps.
    const [id] = await s.create([s.input({ t_us: 500_000, end_t_us: 6_000_000 })])
    expect(s.view(id!)).toMatchObject({ outdated: false, follows: { layer_id: s.clip, t_us: 1_000_000 } })
    s.mcp('delete_layers', { layer_ids: [s.clip] })
    expect(s.view(id!)).toMatchObject({ t_us: 500_000, end_t_us: 6_000_000, outdated: true, follows: null })
    s.mcp('undo', {})
    expect(s.view(id!).outdated).toBe(false)
  })

  it('is raised by a change on any track, by content put into a gap, and by a covered clip moved out', async () => {
    const m = multi()
    const id = await m.tack(1_500_000, 2_500_000)
    const root = () => m.actor.snapshot().compositions[m.actor.snapshot().root_id]!
    m.mcp('update_layer_params', { layer_id: m.c.R, patch: { kind: 'VideoClip', flip_h: true } })
    expect(m.view(id).outdated, 'other track').toBe(true)
    m.mcp('undo', {})
    expect(m.view(id).outdated).toBe(false)
    const gap = await m.tack(8_500_000, 9_500_000)
    m.mcp('add_layers', { layers: [{ track_id: root().tracks[0]!.id, t_start_us: 9_000_000, t_end_us: 10_000_000, content: { kind: 'color', color: { r: 0, g: 0, b: 0, a: 255 } } }] })
    expect(m.view(gap).outdated, 'filled gap').toBe(true)
    m.mcp('move_layers', { layer_ids: [m.c.C], t_start_us: 12_000_000, track_id: root().tracks[0]!.id })
    expect(m.view(id)).toMatchObject({ t_us: 1_500_000, outdated: true, follows: { layer_id: m.c.A } })
  })

  it('moves with the only clip it covers, wherever it goes, and stays current', async () => {
    const m = multi()
    const id = await m.tack(5_200_000, 5_800_000)
    const bRoll = m.actor.snapshot().compositions[m.actor.snapshot().root_id]!.tracks[1]!.id
    m.mcp('move_layers', { layer_ids: [m.c.S], t_start_us: 12_000_000, track_id: bRoll })
    expect(m.view(id)).toMatchObject({ t_us: 12_200_000, end_t_us: 12_800_000, outdated: false })
  })

  it('is not raised by a pure shift, a split or edits outside the range, and is by a trim or a param change inside it', async () => {
    const m = multi()
    const id = await m.tack(3_500_000, 4_500_000)
    const aRoll = () => m.actor.snapshot().compositions[m.actor.snapshot().root_id]!.tracks[0]!.id
    m.mcp('move_layers', { layer_ids: [m.c.D], t_start_us: 6_500_000, track_id: aRoll() })
    m.mcp('trim_layer', { layer_id: m.c.B, edge: 'out', t_edge_us: 4_800_000 })
    m.mcp('update_layer_params', { layer_id: m.c.A, patch: { kind: 'VideoClip', flip_h: true } })
    m.mcp('split_layer', { layer_id: m.c.B, t_cut_us: [4_000_000] })
    expect(m.view(id).outdated).toBe(false)
    m.mcp('undo', {})
    for (const [name, args] of [
      ['trim_layer', { layer_id: m.c.B, edge: 'out', t_edge_us: 4_200_000 }],
      ['update_layer_params', { layer_id: m.c.B, patch: { kind: 'VideoClip', flip_h: true } }],
    ] as const) {
      m.mcp(name, args)
      expect(m.view(id).outdated, name).toBe(true)
      m.mcp('undo', {})
      expect(m.view(id).outdated, `${name} undone`).toBe(false)
    }
  })
})

describe('feedback for the creating client', () => {
  it('reports only that client’s open tacks the call changed, outdated over moved', async () => {
    const m = multi()
    const id = await m.tack(6_500_000, 7_500_000)
    const watched = m.service.tacks.watch('client-one')!
    expect(m.service.tacks.watch('client-two')).toBeNull()
    m.mcp('delete_layers', { layer_ids: [m.c.C], ripple: true })
    expect(m.service.tacks.affectedSince(watched)).toEqual([{ tack_id: id, label: 'x', change: 'moved' }])
    const again = m.service.tacks.watch('client-one')!
    m.mcp('delete_layers', { layer_ids: [m.c.D] })
    expect(m.service.tacks.affectedSince(again)).toEqual([{ tack_id: id, label: 'x', change: 'outdated' }])
    expect(m.service.tacks.toReview('client-one')).toEqual([{ tack_id: id, label: 'x' }])
    m.service.tacks.update(id, { status: 'resolved' }, 'agent')
    expect(m.service.tacks.watch('client-one')).toBeNull()
    expect(m.service.tacks.toReview('client-one')).toEqual([])
  })
})

describe('tack conversations (ADR 0185)', () => {
  const userTack = (s: ReturnType<typeof setup>, text = 'Tighten this pause') =>
    s.service.tacks.createByUser({ composition_id: s.root().id, t_us: 2_000_000, end_t_us: 3_000_000, text })
  const refusal = (fn: () => unknown) => { try { fn() } catch (e) { return e instanceof TackError ? e.error : e } return null }

  it('open a user tack with no session, client or kind, waiting on the agents', () => {
    const s = setup()
    const id = userTack(s)
    expect(s.view(id)).toMatchObject({
      author: 'user', session_id: null, connection_id: null, client: null, activity_id: null, kind: null,
      label: 'Tighten this pause', body: '', status: 'open', awaiting: 'agent', seen_at: null, replies: [],
      range: { composition_id: s.root().id, t_us: 2_000_000, end_t_us: 3_000_000 }, follows: { layer_id: s.clip },
    })
  })

  it('label a user tack by its first line, cut to the label length, and keep the whole text as its body', () => {
    expect(userTackText('  Too slow  ')).toEqual({ label: 'Too slow', body: '' })
    expect(userTackText('Too slow\nCut a beat earlier')).toEqual({ label: 'Too slow', body: 'Too slow\nCut a beat earlier' })
    const long = userTackText('x'.repeat(USER_TACK_LABEL_LENGTH + 5))
    expect(long.label.length).toBe(USER_TACK_LABEL_LENGTH)
    expect(long.label.endsWith('…')).toBe(true)
    expect(long.body.length).toBe(USER_TACK_LABEL_LENGTH + 5)
  })

  it('refuse a blank user tack and a blank reply before anything changes', () => {
    const s = setup()
    expect(refusal(() => userTack(s, '   '))).toBe('InvalidArgument')
    expect(s.service.tacks.size).toBe(0)
    const id = userTack(s)
    expect(refusal(() => s.service.tacks.reply(id, 'user', ' \n '))).toBe('InvalidArgument')
    expect(s.view(id).replies).toEqual([])
  })

  it('hand the move to the side that did not write last', async () => {
    const s = setup()
    const id = userTack(s)
    const answered = await s.run('one', () => s.service.tacks.reply(id, 'agent', 'Cut it to 0.3 s'))
    expect(answered).toMatchObject({ awaiting: 'user', replies: [{ author: 'agent', client: 'client-one', body: 'Cut it to 0.3 s', seen_at: null }] })
    expect(s.service.tacks.reply(id, 'user', 'Still long')).toMatchObject({ awaiting: 'agent', replies: [{ author: 'agent' }, { author: 'user', client: null }] })
    const [theirs] = await s.create([s.input()])
    expect(s.view(theirs!).awaiting).toBe('user')
    expect(s.service.tacks.reply(theirs!, 'user', 'Keep it').awaiting).toBe('agent')
  })

  it("reopen a closed tack on the user's reply, never on an agent's", async () => {
    const s = setup()
    const id = userTack(s)
    s.service.tacks.update(id, { status: 'resolved' }, 'user')
    const replied = await s.run('one', () => s.service.tacks.reply(id, 'agent', 'Done'))
    expect(replied).toMatchObject({ status: 'resolved', awaiting: null })
    expect(s.service.tacks.reply(id, 'user', 'Not quite')).toMatchObject({ status: 'open', awaiting: 'agent' })
  })

  it('refuse an agent reply outside an MCP call', () => {
    const s = setup()
    const id = userTack(s)
    expect(refusal(() => s.service.tacks.reply(id, 'agent', 'Done'))).toBe('NoCurrentCall')
    expect(s.view(id).replies).toEqual([])
  })

  it('refuse a reply past the reply limit', () => {
    const s = setup()
    const id = userTack(s)
    for (let i = 0; i < TACK_REPLY_LIMIT; i++) s.service.tacks.reply(id, 'user', `more ${i}`)
    expect(refusal(() => s.service.tacks.reply(id, 'user', 'one more'))).toBe('ReplyLimit')
    expect(s.view(id).replies.length).toBe(TACK_REPLY_LIMIT)
  })

  it("leave the user's tacks to the user: an agent cannot change or remove one", () => {
    const s = setup()
    const id = userTack(s)
    expect(refusal(() => s.service.tacks.update(id, { status: 'resolved' }, 'agent'))).toBe('UserTack')
    expect(refusal(() => s.service.tacks.update(id, { label: 'Mine now' }, 'agent'))).toBe('UserTack')
    expect(refusal(() => s.service.tacks.delete({ tack_ids: [id] }, 'agent'))).toBe('UserTack')
    expect(s.view(id)).toMatchObject({ status: 'open', label: 'Tighten this pause' })
    expect(s.service.tacks.update(id, { status: 'dismissed' }, 'user').status).toBe('dismissed')
    expect(s.service.tacks.delete({ tack_ids: [id] }, 'user')).toEqual([id])
  })

  it("mark the user's messages seen, and only theirs", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const s = setup()
    const id = userTack(s)
    await s.run('one', () => s.service.tacks.reply(id, 'agent', 'On it'))
    s.service.tacks.reply(id, 'user', 'Thanks')
    await s.run('one', () => s.service.tacks.markSeen([id]))
    const seen = s.view(id)
    expect(seen.seen_at).not.toBeNull()
    expect(seen.replies.map(r => [r.author, r.seen_at !== null])).toEqual([['agent', false], ['user', true]])
    // A later read keeps the stamp it found.
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'))
    await s.run('one', () => s.service.tacks.markSeen([id]))
    expect(s.view(id).seen_at).toBe(seen.seen_at)
    expect(s.view(id).replies[1]!.seen_at).toBe(seen.replies[1]!.seen_at)
  })

  it('never report a user tack to an agent as one of its own', async () => {
    const s = setup()
    const id = userTack(s)
    s.mcp('delete_layers', { layer_ids: [s.clip] })
    await flush()
    expect(s.view(id).outdated).toBe(true)
    expect(s.service.tacks.watch('client-one')).toBeNull()
    expect(s.service.tacks.toReview('client-one')).toEqual([])
  })
})

describe('whom the user\'s messages are for (ADR 0193)', () => {
  const userTack = (s: ReturnType<typeof setup>, text = 'Tighten this pause') =>
    s.service.tacks.createByUser({ composition_id: s.root().id, t_us: 2_000_000, end_t_us: 3_000_000, text })
  const reader = (connection: string, client = `client-${connection}`) => ({ connection_id: connection, client })
  const unseen = (s: ReturnType<typeof setup>, ...readers: ReturnType<typeof reader>[]) => s.service.tacks.userMessages(readers).length
  /** The service told which connections are open, as the MCP host tells it. */
  const open = (s: ReturnType<typeof setup>, ...connections: string[]) =>
    s.service.attachMcpHost({ connected: (id) => connections.includes(id), tacksChanged: () => {} })

  it('give the reply on an agent\'s tack to the connection that opened it', async () => {
    const s = setup()
    open(s, 'one', 'two')
    const [id] = await s.create([s.input()])
    s.service.tacks.reply(id!, 'user', 'Shorter, please')
    expect([unseen(s, reader('one')), unseen(s, reader('two'))]).toEqual([1, 0])
    // Another agent's read shows it and leaves it unseen for its owner.
    await s.run('two', () => s.service.tacks.markSeen([id!]))
    expect(s.view(id!).replies[0]!.seen_at).toBeNull()
    await s.run('one', () => s.service.tacks.markSeen([id!]))
    expect(s.view(id!).replies[0]!.seen_at).not.toBeNull()
    expect(unseen(s, reader('one'))).toBe(0)
  })

  it('give a user tack to every agent until one answers it, then to that one', async () => {
    const s = setup()
    open(s, 'one', 'two')
    const id = userTack(s)
    expect([unseen(s, reader('one')), unseen(s, reader('two'))]).toEqual([1, 1])
    await s.run('two', () => { s.service.tacks.markSeen([id]); s.service.tacks.reply(id, 'agent', 'On it') })
    s.service.tacks.reply(id, 'user', 'And the next one too')
    expect([unseen(s, reader('one')), unseen(s, reader('two'))]).toEqual([0, 1])
    expect(await s.run('one', () => s.service.tacks.forCaller(id))).toBe(false)
    expect(await s.run('two', () => s.service.tacks.forCaller(id))).toBe(true)
  })

  it('hand a closed connection\'s tacks to its client\'s other connections, and to no other client', async () => {
    const s = setup()
    const [id] = await s.create([s.input()])
    s.service.tacks.reply(id!, 'user', 'Shorter, please')
    const again = reader('later', 'client-one')
    open(s, 'one', 'later', 'two')
    expect(unseen(s, again)).toBe(0)
    open(s, 'later', 'two')
    expect([unseen(s, again), unseen(s, reader('two'))]).toEqual([1, 0])
  })

  it('number the user\'s messages in the order written, across project openings', async () => {
    const s = setup()
    const first = userTack(s)
    s.service.tacks.reply(first, 'user', 'More')
    const before = s.service.tacks.userMessages(null)
    expect(before).toHaveLength(2)
    expect(before[1]!).toBeGreaterThan(before[0]!)
    s.service.reset()
    userTack(s)
    const after = s.service.tacks.userMessages(null)
    expect(after).toHaveLength(1)
    expect(after[0]!).toBeGreaterThan(before[1]!)
  })

  it('tell the MCP host when the tacks change', () => {
    const s = setup()
    const tacksChanged = vi.fn()
    s.service.attachMcpHost({ connected: () => true, tacksChanged })
    userTack(s)
    expect(tacksChanged).toHaveBeenCalled()
  })
})

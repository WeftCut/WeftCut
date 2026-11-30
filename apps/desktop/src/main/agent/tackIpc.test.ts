import { describe, expect, it, vi } from 'vitest'
import { createTsActorHost } from '../state/ts-actor-host'
import { blankProject, rootComposition } from '../state/model'
import { seededGen } from '../state/ids'
import { applyAddLayer } from '../state/mutations/add'
import { mediaItemTemplate, videoClipParams } from '../state/mutations/media'
import { AGENT_ACTIVITY_EVENT, type AgentActivityUpdate } from '../../shared/agent-activity'

// The panel's tack actions, end to end through the host's channel routing:
// the same TackStore and delta the MCP verbs use, and never a history entry.
function makeHost() {
  const send = vi.fn()
  const noopFs = { exists: () => false, readFile: () => '', writeFile: () => {}, mkdirp: () => {}, copyFile: () => {}, readdir: () => [], rm: () => {} }
  const host = createTsActorHost({
    send, poolFs: { stat: () => null, statAsync: async () => null },
    fs: noopFs as any, join: (...p: string[]) => p.join('/'),
    napi: { commitWorkspace: async () => {}, pushRecent: () => {}, setLastNewProjectParent: () => {}, enqueueJobsForMedia: () => {} } as any,
    compute: { probeMedia: async () => '{}', hashMediaSource: async () => 'h', parseSubtitles: async () => '{}', synthesizeSpeechCompute: async () => '{}' },
    enqueueWorkspaceCopy: async () => {},
    readFile: () => '',
    statPath: () => ({ kind: 'file' as const, readable: true }),
    workspaceDir: () => null as string | null,
  } as any)
  host.start()
  const create = async (labels: string[], session = false) => host.agent.run('conn', 'Client', 'create_tacks', {}, false, () => {
    if (session) host.agent.begin('Review')
    return host.agent.tacks.create(labels.map((label) => ({ label, body: '', kind: 'note' as const, t_us: 0, end_t_us: null, composition_id: null })))
  })
  const statuses = () => Object.fromEntries(host.agent.tacks.views().map((t) => [t.label, t.status]))
  return { host, send, create, statuses }
}
const flush = () => new Promise<void>((r) => queueMicrotask(r))
const MEDIA = '00000000-0000-0000-0000-0000000000cc'

describe('panel tack actions', () => {
  it('resolve, dismiss and reopen through the activity delta without recording history', async () => {
    const { host, send, create, statuses } = makeHost()
    const [a, b] = await create(['A', 'B'])
    const before = host.actor.historyStatus()
    await flush(); send.mockClear()
    await host.handleInvoke('agent_tacks_set_status', { tack_ids: [a], status: 'resolved' })
    await host.handleInvoke('agent_tacks_set_status', { tack_ids: [b], status: 'dismissed' })
    expect(statuses()).toEqual({ A: 'resolved', B: 'dismissed' })
    await host.handleInvoke('agent_tacks_set_status', { tack_ids: [a], status: 'open' })
    expect(statuses()).toEqual({ A: 'open', B: 'dismissed' })
    await flush()
    const updates = send.mock.calls.filter(([e]) => e === AGENT_ACTIVITY_EVENT).map(([, u]) => u as AgentActivityUpdate)
    expect(updates.flatMap((u) => u.tacks.map((t) => t.id))).toEqual(expect.arrayContaining([a, b]))
    expect(host.actor.historyStatus()).toEqual(before)
    host.stop()
  })

  it('refuses an unknown id or status before changing anything', async () => {
    const { host, create, statuses } = makeHost()
    const [a] = await create(['A'])
    await expect(host.handleInvoke('agent_tacks_set_status', { tack_ids: [a, 'gone'], status: 'resolved' })).rejects.toThrow(/no longer exists/)
    await expect(host.handleInvoke('agent_tacks_set_status', { tack_ids: [a], status: 'done' })).rejects.toThrow(/status/)
    await expect(host.handleInvoke('agent_tacks_delete', { tack_ids: [a], statuses: ['open'] })).rejects.toThrow(/exactly one/)
    expect(statuses()).toEqual({ A: 'open' })
    host.stop()
  })

  it('clears by ids, and refuses a list naming an unknown id before deleting anything', async () => {
    const { host, create, statuses } = makeHost()
    const [a, b] = await create(['A', 'B'])
    expect(await host.handleInvoke('agent_tacks_delete', { tack_ids: [a] })).toEqual({ deleted_tack_ids: [a] })
    expect(statuses()).toEqual({ B: 'open' })
    await expect(host.handleInvoke('agent_tacks_delete', { tack_ids: [b, 'gone'] })).rejects.toThrow(/tack gone not found/)
    expect(statuses()).toEqual({ B: 'open' })
    host.stop()
  })

  it('clears by work session (null: outside one) and by status', async () => {
    const { host, create, statuses } = makeHost()
    const [inSession] = await create(['S'], true)
    const [outside, closed] = await (async () => { host.agent.end('user'); return create(['O', 'C']) })()
    await host.handleInvoke('agent_tacks_set_status', { tack_ids: [closed], status: 'dismissed' })
    expect(await host.handleInvoke('agent_tacks_delete', { statuses: ['resolved', 'dismissed'] })).toEqual({ deleted_tack_ids: [closed] })
    const session = host.agent.tacks.views().find((t) => t.id === inSession)!.session_id
    expect(session).not.toBeNull()
    expect(await host.handleInvoke('agent_tacks_delete', { session_id: null })).toEqual({ deleted_tack_ids: [outside] })
    expect(statuses()).toEqual({ S: 'open' })
    expect(await host.handleInvoke('agent_tacks_delete', { session_id: session })).toEqual({ deleted_tack_ids: [inSession] })
    expect(statuses()).toEqual({})
    host.stop()
  })

  it('the convert path: add_marker carries label, note and anchor as one recorded, undoable entry', async () => {
    const { host } = makeHost()
    // Source [2 s, 4 s) at timeline [1 s, 3 s): the anchor's source 2.5 s plays at 1.5 s.
    const gen = seededGen()
    const project = blankProject(gen, 'tacks')
    project.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 10_000_000)
    const clip = applyAddLayer(project, gen, rootComposition(project).tracks[0]!.id, videoClipParams(MEDIA, 2_000_000, 4_000_000), 1_000_000, 3_000_000)
    host.actor.replaceState(project)
    const before = host.actor.historyStatus().len
    const anchor = { layer: clip, src_us: 2_500_000 }
    await host.handleInvoke('add_marker', { tUs: 1_500_000, endTUs: null, label: 'Pause', note: 'Keep it?', compositionId: null, anchor })
    const [marker] = rootComposition(host.actor.snapshot()).markers
    expect(marker).toMatchObject({ label: 'Pause', note: 'Keep it?', anchor, t_us: 1_500_000 })
    expect(host.actor.historyStatus().len).toBe(before + 1)
    await host.handleInvoke('project_undo', {})
    expect(rootComposition(host.actor.snapshot()).markers).toEqual([])
    host.stop()
  })
})

describe("the user's own tacks from the panel (ADR 0185)", () => {
  it('opens a tack and replies to it through the activity delta, recording nothing', async () => {
    const { host, send } = makeHost()
    const root = rootComposition(host.actor.snapshot()).id
    const before = host.actor.historyStatus()
    const { tack_id } = await host.handleInvoke('agent_tacks_create', { composition_id: root, t_us: 0, end_t_us: null, text: 'Too slow here' }) as { tack_id: string }
    await host.handleInvoke('agent_tacks_reply', { tack_id, body: 'Also the music' })
    await flush()
    expect(host.agent.tacks.views()).toMatchObject([{ id: tack_id, author: 'user', label: 'Too slow here', awaiting: 'agent', replies: [{ author: 'user', body: 'Also the music' }] }])
    const delivered = send.mock.calls.filter(([e]) => e === AGENT_ACTIVITY_EVENT).flatMap(([, u]) => (u as AgentActivityUpdate).tacks.map((t) => t.id))
    expect(delivered).toContain(tack_id)
    expect(host.actor.historyStatus()).toEqual(before)
    host.stop()
  })

  it("clearing an agent's tacks made outside a session leaves the user's", async () => {
    const { host, create } = makeHost()
    const root = rootComposition(host.actor.snapshot()).id
    const [loose] = await create(['Loose'])
    const { tack_id } = await host.handleInvoke('agent_tacks_create', { composition_id: root, t_us: 0, end_t_us: null, text: 'Mine' }) as { tack_id: string }
    expect(await host.handleInvoke('agent_tacks_delete', { session_id: null })).toEqual({ deleted_tack_ids: [loose] })
    expect(host.agent.tacks.views().map((t) => t.id)).toEqual([tack_id])
    host.stop()
  })

  it('refuses a malformed create before the store changes', async () => {
    const { host } = makeHost()
    const root = rootComposition(host.actor.snapshot()).id
    await expect(host.handleInvoke('agent_tacks_create', { composition_id: root, t_us: 0.5, end_t_us: null, text: 'x' })).rejects.toThrow(/t_us/)
    await expect(host.handleInvoke('agent_tacks_create', { composition_id: root, t_us: 0, end_t_us: null, text: 7 })).rejects.toThrow(/text/)
    expect(host.agent.tacks.size).toBe(0)
    host.stop()
  })
})

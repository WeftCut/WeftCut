import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { mapChangeEvent, createTsActorHost, openReportMessage } from './ts-actor-host'
import { PROJECT_FILE } from '../../shared/projectFile'
import { UserMotifStore } from '../motif/store'
import { composeMotifHtml } from '../../shared/motifs/catalog'
import { createAppSettingsStore } from '../app-settings'
import { createViewStateStore } from '../view-state'
import { viewStateDefaults, type ViewState } from '../../shared/view-state'
import { createExportSettingsStore } from '../export-settings'
import { createKeybindingsStore } from '../keybindings'
import { createRecentsStore } from '../recents'
import { createWorkspaceStore } from '../workspace'
import { EDITING_WORKSPACE_ID, activeWorkspaceProfile, type WorkspaceDocument } from '../../shared/workspace'
import { root } from './__tests__/fixtures/project'
import { DEFAULT_CAPTION_FONT_FAMILY } from '../../shared/fonts'
import { EDIT_TRACE_ARG, EDIT_TRACE_PREFIX } from '../../shared/editTrace'
import { applyDerivativesEvent } from './jobs-writeback'
import type { ReviewActionResult, ReviewView } from '../../shared/review'
import { mediaItemTemplate } from './mutations/media'
import { ExportJobError, ExportJobs } from '../exportJobs'
import { normalize } from '../motif/motifPackage'
import { ProjectMotifStore } from '../motif/projectStore'
import { MotifResolver } from '../motif/resolver'
import { ALL_TRUSTED, FOUND_KEPT, libraryRevisions, MotifTrust, TRUST_FILE } from '../motif/trust'
import { newLineage } from '../motif/lineage'
import { sessionView } from '../mcp/server'
import { autosaveMaxWaitMs } from './autosave'
import { rootComposition } from './model'
import { errno } from './__tests__/fixtures/memAtomicIo'
import { WorkspaceFailure } from '../../shared/workspaceErrors'
import type { PortabilityReport } from '../../shared/portability'
import { settleQuitSave } from '../quitSave'
import { SAVE_STATUS_CHANNEL, SAVE_STATUS_EVENT, type SaveStatus } from '../../shared/save-status'
import { parseProjectPath } from '../../shared/projectPath'
import { tempDir } from '../testing/tempDir'

describe('mapChangeEvent', () => {
  it('maps a User ChangeEvent to the project:changed payload shape, refs included', () => {
    const out = mapChangeEvent({ op_id: 'op-1', actor: { kind: 'User' }, timestamp: '2026-06-23T00:00:00.000Z', summary: 'Added clip', affected: [{ kind: 'Layer', id: 'L1' }], new_snapshot: {} as never, diff_hint: { kind: 'Coarse' } })
    expect(out).toEqual({ op_id: 'op-1', actor_kind: 'user', client: null, summary: 'Added clip', timestamp: '2026-06-23T00:00:00.000Z', affected: [{ kind: 'Layer', id: 'L1' }] })
  })
  it('maps an Agent ChangeEvent client through', () => {
    const out = mapChangeEvent({ op_id: 'op-2', actor: { kind: 'Agent', client: 'mcp' }, timestamp: 't', summary: 's', affected: [], new_snapshot: {} as never, diff_hint: { kind: 'Coarse' } })
    expect(out.actor_kind).toBe('agent'); expect(out.client).toBe('mcp')
  })
})

describe('openReportMessage', () => {
  const upgrade = { from: 7, to: 8, backupFile: 'project.v7.wcpr' }
  const baked = (n: number) => Array.from({ length: n }, (_, i) => ({ compositionId: 'c', layerId: `L${i}`, samples: 2, previousMode: 'XY' as const }))
  const motifs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}` }))
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `/home/u/f${i}.mp4`, diagnostic: 'ENOENT' }))

  it('names one of a thing in the singular and more in the plural', () => {
    expect(openReportMessage.relinked(1)).toBe('Relinked 1 media file by content')
    expect(openReportMessage.relinked(2)).toBe('Relinked 2 media files by content')
    expect(openReportMessage.missing(1)).toBe('1 media file missing from the workspace')
    expect(openReportMessage.missing(2)).toBe('2 media files missing from the workspace')
    expect(openReportMessage.gridRepaired(1)).toBe('Repaired 1 timeline field on load')
    expect(openReportMessage.gridRepaired(2)).toBe('Repaired 2 timeline fields on load')
    const one = openReportMessage.schemaUpgraded({ ...upgrade, bakedPositions: baked(1), missingMotifs: motifs(1), missingMedia: files(1) })
    expect(one).toContain('; 1 clip converted to frame-sampled position keys.')
    expect(one).toContain('; 1 Motif could not be copied')
    expect(one).toContain('; 1 media file could not be copied')
    const two = openReportMessage.schemaUpgraded({ ...upgrade, bakedPositions: baked(2), missingMotifs: motifs(2), missingMedia: files(2) })
    expect(two).toContain('; 2 clips converted to frame-sampled position keys.')
    expect(two).toContain('; 2 Motifs could not be copied')
    expect(two).toContain('; 2 media files could not be copied')
  })
})

describe('createTsActorHost — persistence-route integration', () => {
  it('keeps the renderer import response as a media id', async () => {
    const { deps } = makeInMemoryDeps()
    const id = '00000000-0000-0000-0000-0000000000aa'
    deps.compute.probeMedia = async () => JSON.stringify({ ...mediaItemTemplate(id, 'Video', 4_000_000), path_abs: 'C:/clip.mp4' })
    const host = createTsActorHost(deps)
    try {
      expect(await host.handleInvoke('import_media', { path: 'C:/clip.mp4' })).toBe(id)
      expect(host.actor.snapshot().media_pool[id].file_hash_blake3).toBe('h')
    } finally { host.stop() }
  })

  function makeInMemoryDeps() {
    // In-memory filesystem: path → content string.
    const vfs: Record<string, string> = {}
    const dirsMade = new Set<string>()

    const memFs = {
      exists: (p: string) => Object.prototype.hasOwnProperty.call(vfs, p) || dirsMade.has(p),
      readFile: (p: string) => {
        if (!Object.prototype.hasOwnProperty.call(vfs, p)) throw new Error(`vfs: file not found: ${p}`)
        return vfs[p]!
      },
      writeFile: (p: string, t: string) => { vfs[p] = t },
      rename: (a: string, b: string) => { vfs[b] = vfs[a]!; delete vfs[a] },
      mkdirp: (d: string) => { dirsMade.add(d) },
      copyFile: (s: string, d: string) => { vfs[d] = vfs[s]! },
      readdir: (d: string) => Object.keys(vfs).filter((k) => k.startsWith(d + '/') && k.slice(d.length + 1).indexOf('/') === -1).map((k) => k.slice(d.length + 1)),
      rm: (p: string) => { delete vfs[p] },
    }

    // Workspace dir tracking — commitWorkspace updates this.
    let wsDir: string | null = null
    const napiCalls: { method: string; args: unknown[] }[] = []

    const memNapi = {
      commitWorkspace: async (p: string) => { wsDir = p; napiCalls.push({ method: 'commitWorkspace', args: [p] }) },
      endWorkspace: async () => { wsDir = null },
      pushRecent: (_p: string, _n: string) => { napiCalls.push({ method: 'pushRecent', args: [_p, _n] }) },
      setLastNewProjectParent: (_p: string) => { napiCalls.push({ method: 'setLastNewProjectParent', args: [_p] }) },
      enqueueJobsForMedia: async (_j: string) => { napiCalls.push({ method: 'enqueueJobsForMedia', args: [_j] }) },
    }

    const sent: { event: string; payload: unknown }[] = []

    const deps = {
      send: (event: string, payload: unknown) => { sent.push({ event, payload }) },
      poolFs: {
        stat: (p: string) => (memFs.exists(p) ? { size: 0, mtimeSecs: 0 } : null),
        statAsync: async (p: string) => (memFs.exists(p) ? { size: 0, mtimeSecs: 0 } : null),
      },
      fs: memFs,
      join: (...parts: string[]) => parts.join('/').replace(/\/+/g, '/'),
      napi: memNapi,
      compute: { probeMedia: async () => '{}', hashMediaSource: async () => 'h', parseSubtitles: async () => '{}', synthesizeSpeechCompute: async () => '{}' },
      enqueueWorkspaceCopy: async () => {},
      readFile: (p: string) => memFs.readFile(p),
      statPath: () => ({ kind: 'file' as const, readable: true }),
      workspaceDir: () => wsDir,
      appSettings: createAppSettingsStore({ fs: memFs, path: '/cfg/app_settings.json', dir: '/cfg' }),
      viewState: createViewStateStore({ fs: memFs, join: (...parts: string[]) => parts.join('/').replace(/\/+/g, '/') }),
      exportSettings: createExportSettingsStore({ fs: memFs, join: (...parts: string[]) => parts.join('/').replace(/\/+/g, '/') }),
      keybindings: createKeybindingsStore({ fs: memFs, path: '/cfg/keybindings.json', dir: '/cfg' }),
      recents: createRecentsStore({ fs: memFs, path: '/cfg/recents.json', dir: '/cfg' }),
      // debounceMs 0 + immediate timer → writes land synchronously in tests.
      workspace: createWorkspaceStore({ fs: memFs, path: '/cfg/workspaces.json', dir: '/cfg', debounceMs: 0, timer: { set: (cb: () => void) => { cb(); return null }, clear: () => {} } }),
    }

    return { deps, vfs, napiCalls, sent }
  }

  const publicationProject = { parentFolder: '/projects', name: 'Publication', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 }

  function makeExportSessionHost() {
    const fixture = makeInMemoryDeps()
    const sessions: Array<ReturnType<ExportJobs['rendererSession']>> = []
    const jobs = new ExportJobs({
      host: () => host,
      native: async () => null,
      send: event => {
        // The renderer responds to this event by querying and announcing its
        // session. Exercise that handshake against the real lifecycle owner.
        if (event !== 'export:session_ready') return
        const session = jobs.rendererSession()
        jobs.rendererReady('renderer', session.root_id, session.generation)
        sessions.push(session)
      },
    })
    const host = createTsActorHost({ ...fixture.deps, exportJobs: jobs,
      onWorkspaceChanging: () => jobs.forgetRenderer(),
    })
    return { ...fixture, host, jobs, sessions }
  }

  it('saves and closes without requesting an export session, then restores readiness on reopen and Save As', async () => {
    const { host, sessions, vfs } = makeExportSessionHost()
    host.start()
    try {
      const dir = await host.handleInvoke('project_new_workspace', publicationProject)
      expect(sessions).toHaveLength(1)
      const marker = await host.handleInvoke('add_marker', { tUs: 1_000_000 })
      await host.published(() => host.handleInvoke('project_close', {}))
      expect(host.openedProject()).toBeNull()
      expect(host.publication().summary).toBeNull()
      expect(sessions).toHaveLength(1)
      const saved = JSON.parse(vfs[`${dir}/project.wcpr`]!)
      expect(saved.compositions[saved.root_id].markers).toEqual([expect.objectContaining({ id: marker })])

      await host.handleInvoke('project_open', { path: dir })
      expect(sessions).toHaveLength(2)
      expect(sessions[1]?.root_id).toBe(host.actor.snapshot().root_id)
      await host.handleInvoke('project_save_as', { path: '/projects/Copy' })
      expect(sessions).toHaveLength(3)
      await host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })
      expect(sessions).toHaveLength(4)
      expect(sessions[3]?.root_id).toBe(host.actor.snapshot().root_id)
      expect(sessions[3]?.root_id).not.toBe(sessions[0]?.root_id)
    } finally { host.stop() }
  })

  it('restores export readiness for the retained project when saving its edits on close fails', async () => {
    const { deps, host, jobs, sessions } = makeExportSessionHost()
    host.start()
    try {
      const dir = await host.handleInvoke('project_new_workspace', publicationProject)
      await host.handleInvoke('add_marker', { tUs: 1_000_000 })
      deps.fs.writeFile = () => { throw new Error('disk full') }
      await expect(host.handleInvoke('project_close', {})).rejects.toThrow('disk full')
      expect(host.openedProject()).toEqual({ dir })
      expect(sessions).toHaveLength(2)
      expect(sessions[1]).toEqual(jobs.rendererSession())
    } finally { host.stop() }
  })

  // `media://{id}` is listed per pooled file, so a client that caches the list
  // hears when the pool's files or their names change — and only then.
  it('tells MCP clients the resource list changed when the pool does', async () => {
    const { deps } = makeInMemoryDeps()
    const mcpResourcesChanged = vi.fn()
    const host = createTsActorHost({ ...deps, mcpResourcesChanged })
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      mcpResourcesChanged.mockClear()
      await host.handleInvoke('add_marker', { tUs: 1_000_000 })
      expect(mcpResourcesChanged).not.toHaveBeenCalled()
      const MID = '00000000-0000-0000-0000-0000000000aa'
      expect(host.actor.dispatch('add_media_item', { media: mediaItemTemplate(MID, 'Video', 4_000_000) }).ok).toBe(true)
      expect(mcpResourcesChanged).toHaveBeenCalledTimes(1)
      expect(host.actor.dispatch('remove_media', { media: MID, force: false }).ok).toBe(true)
      expect(mcpResourcesChanged).toHaveBeenCalledTimes(2)
    } finally { host.stop() }
  })

  it('publishes versioned full views and receipts without changing raw results', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      expect(host.publication()).toEqual({ version: { session: 0, revision: 0 }, summary: null })
      const opened = await host.published(() => host.handleInvoke('project_new_workspace', publicationProject))
      expect(opened.value).toBe('/projects/Publication')
      expect(opened.publication).toEqual({ session: 1, revision: 1 })
      const added = await host.published(() => host.handleInvoke('add_marker', { tUs: 1_000_000 }))
      expect(typeof added.value).toBe('string')
      expect(added.publication).toEqual({ session: 1, revision: 2 })
      const view = host.publication()
      expect(view.version).toEqual(added.publication)
      expect(view.summary?.compositions[view.summary.root_id].markers[0].id).toBe(added.value)
      expect(sent.filter(row => row.event === 'project:changed').at(-1)?.payload).toMatchObject({ publication: added.publication })
      expect(await host.handleInvoke('project_publication', {})).toEqual({ ...view, viewId: expect.any(Number) })
      expect(await host.handleInvoke('project_summary', {})).toEqual(view.summary)
      expect(await host.published(() => host.handleInvoke('project_summary', {}))).toEqual({ value: view.summary, publication: null })
      expect((await host.published(() => host.handleInvoke('update_marker', { markerId: added.value, patch: { label: '' } }))).publication).toBeNull()
      const raw = await host.handleInvoke('add_marker', { tUs: 2_000_000 })
      expect(typeof raw).toBe('string')
      const before = host.publication().version
      await expect(host.published(() => host.handleInvoke('update_marker', { id: 'missing', patch: {} }))).rejects.toThrow()
      expect(host.publication().version).toEqual(before)
    } finally { host.stop() }
  })

  it('advances revision for undo, unrecorded preferences and MCP writes, independent of history cursor', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    await host.handleInvoke('project_new_workspace', publicationProject)
    await host.handleInvoke('add_marker', { tUs: 1_000_000 })
    const before = host.publication().version
    expect(host.actor.dispatch('undo', {}).ok).toBe(true)
    expect(host.publication().version).toEqual({ ...before, revision: before.revision + 1 })
    expect(host.actor.dispatch('update_project_settings', { patch: { prefer_proxies: true } }).ok).toBe(true)
    expect(host.publication().version.revision).toBe(before.revision + 2)
    const priorMcp = host.publication().version
    expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
    expect(host.publication().version).toEqual({ ...priorMcp, revision: priorMcp.revision + 1 })
    // A direct whole-state swap also creates a fresh session, even with the
    // same persisted project UUID (reopen is not ordinary undo).
    host.actor.replaceState(host.actor.snapshot())
    expect(host.publication().version.session).toBe(priorMcp.session + 1)
    host.stop()
  })

  it('retains the last settled publication during replacement, then publishes once after opened is updated', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      const old = host.publication()
      let release!: () => void
      const push = deps.napi.pushRecent
      deps.napi.pushRecent = vi.fn(async (...args: Parameters<typeof push>) => {
        push(...args)
        await new Promise<void>(resolve => { release = resolve })
      })
      const count = sent.filter(row => row.event === 'project:changed').length
      const opening = host.published(() => host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' }))
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      expect(host.actor.snapshot().metadata.name).toBe('Next')
      expect(host.publication()).toEqual(old)
      expect(sent.filter(row => row.event === 'project:changed')).toHaveLength(count)
      release()
      const receipt = await opening
      expect(host.publication().summary?.name).toBe('Next')
      expect(host.publication().version).toEqual(receipt.publication)
      expect(receipt.publication?.session).toBe(old.version.session + 1)
      expect(sent.filter(row => row.event === 'project:changed')).toHaveLength(count + 1)
    } finally { host.stop() }
  })

  it('rotates sessions for same-project reopen, Save As and Close, and publishes null only on Close', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const dir = await host.handleInvoke('project_new_workspace', publicationProject)
    const id = host.publication().summary!.project_id
    await host.handleInvoke('project_open', { path: dir })
    expect(host.publication().version.session).toBe(2)
    expect(host.publication().summary!.project_id).toBe(id)
    await host.handleInvoke('project_save_as', { path: '/projects/Copy' })
    expect(host.publication().version.session).toBe(3)
    const closed = await host.published(() => host.handleInvoke('project_close', {}))
    expect(closed.publication?.session).toBe(4)
    expect(host.publication()).toEqual({ version: closed.publication, summary: null })
    host.stop()
  })

  it('opens a project by its project file as by its folder', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const dir = await host.handleInvoke('project_new_workspace', publicationProject) as string
    await host.handleInvoke('project_close', {})
    await host.handleInvoke('project_open', { path: `${dir}/${PROJECT_FILE}` })
    expect(host.openedProject()?.dir).toBe(dir)
    expect(await host.projects.open(`${dir}/${PROJECT_FILE}`)).toMatchObject({ dir, already_open: true })
    host.stop()
  })

  it("leaves the project open as it is when the user's open names any spelling of its file", async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const dir = await host.handleInvoke('project_new_workspace', publicationProject) as string
    const session = host.publication().version.session
    expect(await host.handleInvoke('project_open', { path: `${dir}/./${PROJECT_FILE}`, keep_if_open: true })).toEqual({ already_open: true })
    expect(host.publication().version.session, 'the open project was reloaded').toBe(session)
    // Without the flag the same open is a reload from disk.
    expect(await host.handleInvoke('project_open', { path: `${dir}/${PROJECT_FILE}` })).toEqual({ already_open: false })
    expect(host.publication().version.session).toBe(session + 1)
    host.stop()
  })

  it('does not invent a session on failed replacement or flush, but reports an actual swap despite later failure', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', publicationProject)
    const old = host.publication()
    await expect(host.handleInvoke('project_open', { path: '/missing' })).rejects.toThrow()
    expect(host.publication()).toEqual(old)
    await host.handleInvoke('add_marker', { tUs: 1_000_000 })
    const marked = host.publication()
    const write = deps.fs.writeFile
    deps.fs.writeFile = () => { throw new Error('disk full') }
    await expect(host.handleInvoke('project_close', {})).rejects.toThrow('disk full')
    expect(host.publication()).toEqual(marked)
    expect(host.openedProject()).toEqual({ dir: '/projects/Publication' })
    deps.fs.writeFile = write
    deps.napi.pushRecent = () => { throw new Error('recent list failed') }
    await expect(host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })).rejects.toThrow('recent list failed')
    expect(host.publication().summary?.name).toBe('Next')
    expect(host.publication().version.session).toBe(old.version.session + 1)
    expect(host.openedProject()).toEqual({ dir: '/projects/Next' })
    const nextSession = host.publication().version.session
    await expect(host.handleInvoke('project_save_as', { path: '/projects/Copy' })).rejects.toThrow('recent list failed')
    expect(host.publication().version.session).toBe(nextSession + 1)
    expect(host.openedProject()).toEqual({ dir: '/projects/Copy' })
    host.stop()
  })

  it('does not turn projection failures into a closed project or read the projection merely to create a receipt', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    await host.handleInvoke('project_new_workspace', publicationProject)
    const mediaId = '00000000-0000-0000-0000-0000000000aa'
    const base = host.actor.snapshot()
    host.actor.replaceState({ ...base, media_pool: { [mediaId]: {
      id: mediaId, label: null, path_abs: '/clip.mp4', path_rel: parseProjectPath('Media/clip.mp4'),
      kind: 'Video', metadata: { duration_us: 1_000_000 }, file_hash_blake3: 'x', file_size: 0, file_mtime: 0,
      imported_at: '2026-01-01T00:00:00Z', decode_route: { route: 'bypass' },
      conform_path: null, waveform_path: null, thumbnails_dir: null,
    } } })
    const beforeJob = host.publication().version
    expect(applyDerivativesEvent(host.actor, { media_id: mediaId, patch: { conform_path: '/conform.wav' } }).ok).toBe(true)
    expect(host.publication().version).toEqual({ ...beforeJob, revision: beforeJob.revision + 1 })
    deps.poolFs.stat = vi.fn(() => { throw new Error('projection failed') })
    // The item changes again, so the next projection reads its files.
    expect(applyDerivativesEvent(host.actor, { media_id: mediaId, patch: { conform_path: '/conform-2.wav' } }).ok).toBe(true)
    const result = await host.published(() => host.handleInvoke('add_marker', { tUs: 1_000_000 }))
    expect(result.publication).not.toBeNull()
    expect(deps.poolFs.stat).not.toHaveBeenCalled()
    await expect(host.handleInvoke('project_publication', {})).rejects.toThrow('projection failed')
    expect(host.openedProject()).not.toBeNull()
    host.stop()
  })

  it('carries edit timing through real command stages and refresh without persisting it', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const id = 'edit-12345678-1234-1234-1234-123456789abc'
    host.start()
    try {
      await host.handleInvoke('add_marker', { tUs: 1_000_000, [EDIT_TRACE_ARG]: id })
      expect(sent.find(row => row.event === 'project:changed')?.payload).toMatchObject({ [EDIT_TRACE_ARG]: id })
      await host.handleInvoke('project_summary', { [EDIT_TRACE_ARG]: id })
      const rows = log.mock.calls.map(([line]) => JSON.parse(String(line).slice(EDIT_TRACE_PREFIX.length + 1)))
      expect(rows.map(row => row.phase)).toEqual(['main.command.add_marker', 'main.summary'])
      expect(rows[0].commandAccepted).toBe(true)
      expect(rows[0].spans.map((span: { stage: string }) => span.stage)).toEqual(expect.arrayContaining([
        'recipe', 'reconcile_markers', 'produce_including_finalize', 'validate', 'notify_subscribers',
      ]))
      expect(JSON.stringify(host.actor.snapshot())).not.toContain(id)
      log.mockClear()
      await host.handleInvoke('add_marker', { tUs: 2_000_000 })
      expect(log).not.toHaveBeenCalled()
      expect(sent.filter(row => row.event === 'project:changed').at(-1)?.payload).not.toHaveProperty(EDIT_TRACE_ARG)
    } finally { host.stop(); log.mockRestore() }
  })

  it('applies the live font preference to UI and MCP text without rewriting existing clips', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const trackId = root(host.actor.snapshot()).tracks[0].id
    const fonts = () => root(host.actor.snapshot()).tracks.flatMap((t) => t.layers)
      .flatMap((l) => l.params.kind === 'Text' ? [l.params.font.family] : [])
    expect(host.actor.command('add_text_layer', { trackId, tStartUs: 0, durationUs: 1_000_000 }).ok).toBe(true)
    const snapshot = host.actor.snapshot(), history = host.actor.historyStatus()
    await host.handleInvoke('app_settings_set', { patch: { default_text_font: 'Example Sans' } })
    expect(host.actor.snapshot()).toBe(snapshot)
    expect(host.actor.historyStatus()).toEqual(history)
    expect(host.actor.command('add_text_layer', { trackId, tStartUs: 1_000_000, durationUs: 1_000_000 }).ok).toBe(true)
    const spec = { layers: [{ track_id: trackId, t_start_us: 2_000_000, t_end_us: 3_000_000, content: { kind: 'text', content: 'Title' } }] }
    expect(fonts()).toEqual([DEFAULT_CAPTION_FONT_FAMILY, 'Example Sans'])
    expect(host.actor.mcpCall('add_layers', JSON.stringify(spec)).ok).toBe(true)
    await host.handleInvoke('app_settings_set', { patch: { default_text_font: '' } })
    expect(host.actor.command('add_text_layer', { trackId, tStartUs: 3_000_000, durationUs: 1_000_000 }).ok).toBe(true)
    expect(fonts()).toEqual([DEFAULT_CAPTION_FONT_FAMILY, 'Example Sans', 'Example Sans', DEFAULT_CAPTION_FONT_FAMILY])
    host.actor.dispatch('undo', {})
    host.actor.dispatch('redo', {})
    expect(fonts()).toEqual([DEFAULT_CAPTION_FONT_FAMILY, 'Example Sans', 'Example Sans', DEFAULT_CAPTION_FONT_FAMILY])
  })

  it('the playhead read takes the project as it is when the editor answers, not when it was asked', async () => {
    const { deps } = makeInMemoryDeps()
    let answer: ((r: import('../../shared/editorPlayhead').EditorPlayheadReport) => void) | undefined
    const host = createTsActorHost({ ...deps, readEditorPlayhead: () => new Promise((resolve) => { answer = resolve }) })
    const idOf = (r: ReturnType<typeof host.actor.dispatch>): string => {
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return r.value as string
    }
    const track = idOf(host.actor.dispatch('add_track', {}))
    const layer = idOf(host.actor.dispatch('add_layer', { track, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }))
    const asked = host.playhead!()
    expect(answer).toBeDefined()
    // The user renames the clip while the question is with the editor.
    expect(host.actor.dispatch('update_layer', { layer, patch: { label: 'Renamed' } }).ok).toBe(true)
    const root = host.actor.snapshot().root_id
    answer!({ root_id: root, composition_id: root, t_us: 500_000, timecode: '00:00:00:15', playing: false, range: null, selection: [layer] })
    const view = await asked as { under_playhead: Array<{ layer_id: string; label: string }> }
    expect(view.under_playhead).toEqual([expect.objectContaining({ layer_id: layer, label: 'Renamed' })])
  })

  it('app settings immediately control cleanup without changing project state or history', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    const idOf = (r: ReturnType<typeof host.actor.dispatch>): string => {
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return r.value as string
    }
    const track = idOf(host.actor.dispatch('add_track', {}))
    const layer = idOf(host.actor.dispatch('add_layer', { track, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }))
    const snapshot = host.actor.snapshot(), history = host.actor.historyStatus()
    await host.handleInvoke('app_settings_set', { patch: { auto_delete_empty_tracks: false } })
    expect(host.actor.snapshot()).toBe(snapshot)
    expect(host.actor.historyStatus()).toEqual(history)
    expect(host.actor.dispatch('delete_layers', { layers: [layer] }).ok).toBe(true)
    expect(root(host.actor.snapshot()).tracks.find((t) => t.id === track)?.layers).toEqual([])
    host.actor.dispatch('undo', {})
    await host.handleInvoke('app_settings_set', { patch: { auto_delete_empty_tracks: true } })
    expect(host.actor.dispatch('delete_layers', { layers: [layer] }).ok).toBe(true)
    expect(root(host.actor.snapshot()).tracks.some((t) => t.id === track)).toBe(false)
  })

  it('serializes opening and closing resources even when close arrives during commit', async () => {
    const { deps } = makeInMemoryDeps()
    let release!: () => void
    const entered = vi.fn()
    const commit = deps.napi.commitWorkspace
    deps.napi.commitWorkspace = async p => { entered(); await new Promise<void>(r => { release = r }); await commit(p) }
    const endWorkspace = vi.fn(async () => {})
    const onWorkspaceChanging = vi.fn(), onWorkspaceOpened = vi.fn()
    const host = createTsActorHost({ ...deps, napi: { ...deps.napi, endWorkspace }, onWorkspaceChanging, onWorkspaceOpened })
    const opening = host.handleInvoke('project_new_workspace', {
      parentFolder: '/projects', name: 'pending', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1,
    })
    await vi.waitFor(() => expect(entered).toHaveBeenCalled())
    await expect(host.handleInvoke('import_media', { path: '/source/clip.wav' })).rejects.toThrow(/Project is changing/)
    const closing = host.handleInvoke('project_close', {})
    expect(host.openedProject()).toBeNull()
    expect(endWorkspace).not.toHaveBeenCalled()
    release()
    await Promise.all([opening, closing])
    expect(endWorkspace).toHaveBeenCalledOnce()
    expect(host.openedProject()).toBeNull()
    expect(onWorkspaceChanging.mock.invocationCallOrder.at(-1)).toBeGreaterThan(onWorkspaceOpened.mock.invocationCallOrder.at(-1)!)
    host.stop()
  })

  it('close waits for the font copy in flight before it lets the folder go, then tells the font store no folder is open', async () => {
    const { deps } = makeInMemoryDeps()
    const order: string[] = []
    let copyLands!: () => void
    const fonts = {
      drain: vi.fn(() => new Promise<void>(r => { copyLands = () => { order.push('copy landed'); r() } })),
      projectChanged: vi.fn((dir: string | null) => { order.push(`folder ${dir}`) }),
      published: vi.fn(),
      motifFolderChanged: vi.fn(),
      collectNow: vi.fn(async () => {}),
      missing: () => [],
      uncarried: () => [],
      view: () => null,
    }
    const endWorkspace = vi.fn(async () => { order.push('workspace ended') })
    fonts.drain.mockImplementationOnce(async () => {})
    const host = createTsActorHost({ ...deps, napi: { ...deps.napi, endWorkspace }, fonts })
    const dir = await host.handleInvoke('project_new_workspace', publicationProject)
    expect(fonts.projectChanged).toHaveBeenLastCalledWith(dir)
    expect(fonts.published).toHaveBeenCalled()
    let closed = false
    const closing = (host.handleInvoke('project_close', {}) as Promise<unknown>).then(() => { closed = true })
    await vi.waitFor(() => expect(fonts.drain).toHaveBeenCalledTimes(2))
    expect(closed).toBe(false)
    expect(endWorkspace).not.toHaveBeenCalled()
    copyLands()
    await closing
    expect(order).toEqual([`folder ${dir}`, 'copy landed', 'workspace ended', 'folder null'])
    host.stop()
  })

  it('the check dialog copies fonts before it reports what the folder lacks; the read the agents share copies nothing', async () => {
    const { deps } = makeInMemoryDeps()
    const order: string[] = []
    const lacking = { family: 'Example', weight: 400, italic: false, layer_ids: ['L1'] }
    let copied = false
    const fonts = {
      drain: vi.fn(async () => {}),
      collectNow: vi.fn(async () => { order.push('collect'); copied = true }),
      projectChanged: vi.fn(),
      published: vi.fn(),
      motifFolderChanged: vi.fn(),
      missing: () => [],
      uncarried: () => { order.push('report'); return copied ? [] : [lacking] },
      view: () => null,
    }
    const host = createTsActorHost({ ...deps, fonts })
    await host.handleInvoke('project_new_workspace', publicationProject)
    expect(host.portability()?.fonts.missing, 'a read reports the folder as it stands').toEqual([lacking])
    expect(fonts.collectNow).not.toHaveBeenCalled()
    order.length = 0
    const report = await host.handleInvoke('project_portability', {}) as PortabilityReport
    expect(order).toEqual(['collect', 'report'])
    expect(report.fonts.missing).toEqual([])
    host.stop()
  })

  it('the pack dialog sizes the pack after the fonts its check copies back', async () => {
    const { deps } = makeInMemoryDeps()
    const order: string[] = []
    const fonts = {
      drain: vi.fn(async () => {}),
      collectNow: vi.fn(async () => { order.push('collect') }),
      projectChanged: vi.fn(),
      published: vi.fn(),
      motifFolderChanged: vi.fn(),
      missing: () => [],
      uncarried: () => [],
      view: () => null,
    }
    const contentFs = new Proxy({}, { get: () => { order.push('list'); throw new Error('listing stops here') } })
    const host = createTsActorHost({ ...deps, fonts, packNative: {} as never, contentFs: contentFs as never })
    await host.handleInvoke('project_new_workspace', publicationProject)
    await host.handleInvoke('project_pack_plan', {}).catch(() => {})
    expect(order.slice(0, 2)).toEqual(['collect', 'list'])
    host.stop()
  })

  it('close copies the user style TASTE.md extends into Styles/ when nothing has read the tokens since the edit', async () => {
    const { deps } = makeInMemoryDeps()
    const root = mkdtempSync(nodePath.join(tmpdir(), 'host-project-styles-'))
    try {
      const user = nodePath.join(root, 'user')
      mkdirSync(nodePath.join(user, 'mine'), { recursive: true })
      writeFileSync(nodePath.join(user, 'mine', 'STYLE.md'), '---\ntokens: {}\n---\n')
      const builtin = nodePath.join(import.meta.dirname, '../../shared/styles/builtin')
      const host = createTsActorHost({ ...deps, styleDirs: { builtin, user } })
      const dir = await host.handleInvoke('project_new_workspace', { ...publicationProject, parentFolder: nodePath.join(root, 'projects') }) as string
      // Edited outside the app (an editor, an agent in the folder).
      mkdirSync(dir, { recursive: true })
      writeFileSync(nodePath.join(dir, 'TASTE.md'), '---\nextends: mine\n---\n')
      await host.handleInvoke('project_close', {})
      expect(existsSync(nodePath.join(dir, 'Styles', 'mine', 'STYLE.md'))).toBe(true)
      host.stop()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('project_open flushes pending edits to the current workspace before switching', async () => {
    vi.useFakeTimers()
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()

    try {
      const targetDir = await host.handleInvoke('project_new_workspace', {
        parentFolder: '/projects',
        name: 'target',
        width: 1920,
        height: 1080,
        fpsNum: 30,
        fpsDen: 1,
      }) as string
      const currentDir = await host.handleInvoke('project_new_workspace', {
        parentFolder: '/projects',
        name: 'current',
        width: 1920,
        height: 1080,
        fpsNum: 30,
        fpsDen: 1,
      }) as string

      await host.handleInvoke('add_track', { kind: 'Video', name: 'Unsaved' })
      await host.handleInvoke('project_open', { path: targetDir })

      const persisted = JSON.parse(vfs[`${currentDir}/project.wcpr`]!) as {
        compositions: Record<string, { tracks: Array<{ label: string | null; role: string | null }> }>; root_id: string
      }
      // The flushed edit is the third track; it stores no label, because a
      // spawned lane's name is derived renderer-side.
      expect(persisted.compositions[persisted.root_id].tracks).toHaveLength(3)
      expect(persisted.compositions[persisted.root_id].tracks.at(-1)).toMatchObject({ label: null, role: null })
      expect(await host.handleInvoke('project_summary', {})).toMatchObject({ name: 'target' })
    } finally {
      host.stop()
      vi.useRealTimers()
    }
  })

  it.each([
    { nextName: 'Example', removeRecent: true, closeFirst: false },
    { nextName: 'Other', removeRecent: true, closeFirst: false },
    { nextName: 'Example', removeRecent: false, closeFirst: false },
    { nextName: 'Example', removeRecent: true, closeFirst: true },
  ])('recreates a deleted workspace while the app stays open: %j', async ({ nextName, removeRecent, closeFirst }) => {
    const parent = mkdtempSync(nodePath.join(tmpdir(), 'weftcut-deleted-project-'))
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost({ ...deps, join: nodePath.join, fs: {
      exists: existsSync,
      readFile: (p) => readFileSync(p, 'utf8'),
      writeFile: (p, text) => writeFileSync(p, text, 'utf8'),
      mkdirp: (p) => { mkdirSync(p, { recursive: true }) },
      copyFile: copyFileSync,
      readdir: readdirSync,
      rm: (p) => rmSync(p, { force: true }),
      rename: renameSync,
    } })
    const args = { parentFolder: parent, name: 'Example', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 }
    try {
      const dir = await host.handleInvoke('project_new_workspace', args) as string
      deps.recents.push(dir, args.name)
      if (closeFirst) await host.handleInvoke('project_close', {})
      // Delete only our generated fixture, never an existing user project.
      expect(nodePath.dirname(dir)).toBe(parent)
      rmSync(dir, { recursive: true })
      if (removeRecent) {
        await host.handleInvoke('recents_remove', { path: dir })
        expect(deps.recents.list()).toEqual([])
      }
      // Explicit Save must not claim that the deleted project was saved.
      if (!closeFirst) await expect(host.handleInvoke('project_save', {})).rejects.toMatchObject({ code: 'ENOENT' })
      const nextDir = nodePath.join(parent, nextName)
      await expect(host.handleInvoke('project_new_workspace', { ...args, name: nextName })).resolves.toBe(nextDir)
      expect(existsSync(nodePath.join(nextDir, 'project.wcpr'))).toBe(true)
    } finally {
      host.stop()
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it.each(['EACCES', 'ENOSPC', 'ENOENT'])('keeps save failures blocking replacement when the old directory exists and edits are unsaved: %s', async (code) => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const args = { parentFolder: '/projects', name: 'Existing', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 }
    try {
      await host.handleInvoke('project_new_workspace', args)
      await host.handleInvoke('add_marker', { tUs: 1_000_000 })
      const failure = Object.assign(new Error('Cannot save'), { code })
      deps.fs.writeFile = () => { throw failure }
      await expect(host.handleInvoke('project_new_workspace', { ...args, name: 'Next' })).rejects.toBe(failure)
      expect(host.openedProject()).toEqual({ dir: '/projects/Existing' })
      expect(deps.fs.exists('/projects/Next')).toBe(false)
    } finally { host.stop() }
  })

  describe('what a replacement leaves unsaved', () => {
    /** A started host on fake timers that records every project.wcpr write. */
    function recordingHost() {
      vi.useFakeTimers()
      const fixture = makeInMemoryDeps()
      const write = fixture.deps.fs.writeFile
      const writes: string[] = []
      fixture.deps.fs.writeFile = (p: string, t: string) => { if (p.endsWith('/project.wcpr')) writes.push(p); write(p, t) }
      const host = createTsActorHost(fixture.deps)
      host.start()
      /** Long enough for every autosave timer an unsaved state arms to fire. */
      const settle = () => vi.advanceTimersByTimeAsync(autosaveMaxWaitMs(host.actor.snapshot().settings) * 2)
      const done = () => { host.stop(); vi.useRealTimers() }
      return { ...fixture, host, writes, settle, done }
    }

    it('opening, creating and Save As with no edit leave nothing unsaved and write nothing more', async () => {
      const t = recordingHost()
      try {
        const first = await t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'First' }) as string
        await t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Second' })
        expect(t.host.hasUnsavedEdits()).toBe(false)
        await t.host.handleInvoke('project_open', { path: first })
        expect(t.host.hasUnsavedEdits()).toBe(false)
        await t.host.handleInvoke('project_save_as', { path: '/projects/Copy' })
        expect(t.host.hasUnsavedEdits()).toBe(false)
        // Each lifecycle step wrote only its own files: New its project, a
        // switch the outgoing one's flush, Save As the copy.
        const lifecycle = [...t.writes]
        await t.settle()
        expect(t.writes).toEqual(lifecycle)
        expect(t.host.hasUnsavedEdits()).toBe(false)
      } finally { t.done() }
    })

    it('an open whose load repaired the project is not an edit: the repair is written with the next edit', async () => {
      const t = recordingHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        const marker = await t.host.handleInvoke('add_marker', { tUs: 1_000_000 }) as string
        await t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Elsewhere' })
        // Off the frame grid, as an older build may have left it: the load
        // repairs it in memory.
        const file = `${dir}/project.wcpr`
        const onDisk = JSON.parse(t.vfs[file]!)
        onDisk.compositions[onDisk.root_id].markers[0].t_us = 1_000_001
        t.vfs[file] = JSON.stringify(onDisk)

        await t.host.handleInvoke('project_open', { path: dir })
        expect(t.host.hasUnsavedEdits()).toBe(false)
        const before = t.writes.length
        await t.settle()
        expect(t.writes.slice(before)).toEqual([])

        await t.host.handleInvoke('add_track', {})
        expect(t.host.hasUnsavedEdits()).toBe(true)
        await t.settle()
        expect(t.writes.slice(before)).toEqual([file])
        const saved = JSON.parse(t.vfs[file]!)
        expect(saved.compositions[saved.root_id].markers).toEqual([expect.objectContaining({ id: marker, t_us: 1_000_000 })])
      } finally { t.done() }
    })
  })

  describe('saveNow, the save of a session the OS is ending', () => {
    /** A started host on fake timers, so autosave writes only when a test
     *  says. `writes` lists every project.wcpr write attempted; those of
     *  `failing` paths fail with ENOSPC. `hooks.changing` runs while a
     *  replacement is in flight. */
    function sessionHost() {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fixture = makeInMemoryDeps()
      const write = fixture.deps.fs.writeFile
      const writes: string[] = []
      const failing = new Set<string>()
      fixture.deps.fs.writeFile = (p: string, text: string) => {
        if (p.endsWith('/project.wcpr')) writes.push(p)
        if (failing.has(p)) throw errno('ENOSPC')
        write(p, text)
      }
      const hooks = { changing: () => {} }
      const host = createTsActorHost({ ...fixture.deps, onWorkspaceChanging: () => hooks.changing() })
      host.start()
      const savedMarkers = (dir: string): string[] => {
        const saved = JSON.parse(fixture.vfs[`${dir}/project.wcpr`]!)
        return saved.compositions[saved.root_id].markers.map((m: { id: string }) => m.id)
      }
      const done = () => { host.stop(); vi.useRealTimers(); vi.restoreAllMocks() }
      return { ...fixture, host, writes, failing, hooks, savedMarkers, done }
    }

    it('writes an edit the autosave timers have not written yet, before returning', async () => {
      const t = sessionHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        const marker = await t.host.handleInvoke('add_marker', { tUs: 1_000_000 }) as string
        expect(t.savedMarkers(dir)).toEqual([])
        t.writes.length = 0
        t.host.saveNow()
        expect(t.writes).toEqual([`${dir}/project.wcpr`])
        expect(t.savedMarkers(dir)).toEqual([marker])
        expect(t.host.hasUnsavedEdits()).toBe(false)
      } finally { t.done() }
    })

    it('writes nothing when every edit is on disk', async () => {
      const t = sessionHost()
      try {
        await t.host.handleInvoke('project_new_workspace', publicationProject)
        await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        await vi.advanceTimersByTimeAsync(autosaveMaxWaitMs(t.host.actor.snapshot().settings) * 2)
        expect(t.host.hasUnsavedEdits()).toBe(false)
        t.writes.length = 0
        t.host.saveNow()
        expect(t.writes).toEqual([])
      } finally { t.done() }
    })

    it('a failed write throws and leaves the edits unsaved', async () => {
      const t = sessionHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        t.failing.add(`${dir}/project.wcpr`)
        expect(() => t.host.saveNow()).toThrow(expect.objectContaining({ code: 'ENOSPC' }))
        expect(t.host.hasUnsavedEdits()).toBe(true)
      } finally { t.done() }
    })

    it('writes nothing after Quit Without Saving', async () => {
      const t = sessionHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        t.failing.add(`${dir}/project.wcpr`)
        await expect(t.host.shutdown()).rejects.toMatchObject({ code: 'ENOSPC' })
        t.host.abandon()
        t.failing.clear()
        t.writes.length = 0
        t.host.saveNow()
        expect(t.writes).toEqual([])
        expect(t.savedMarkers(dir)).toEqual([])
      } finally { t.done() }
    })

    it('writes nothing while a replacement is in flight', async () => {
      const t = sessionHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        // Save As goes on past a failed flush of the outgoing folder, so the
        // edit is still unsaved while the replacement runs.
        t.failing.add(`${dir}/project.wcpr`)
        let inFlight: { unsaved: boolean; writes: string[] } | null = null
        t.hooks.changing = () => {
          t.writes.length = 0
          t.host.saveNow()
          inFlight = { unsaved: t.host.hasUnsavedEdits(), writes: [...t.writes] }
        }
        await t.host.handleInvoke('project_save_as', { path: '/projects/Copy' })
        expect(inFlight).toEqual({ unsaved: true, writes: [] })
      } finally { t.done() }
    })
  })

  describe('a flush that fails aborts the replacement before anything changes', () => {
    /** A started host on fake timers, so autosave writes only when a test
     *  says; writes of `failing` paths fail with EACCES. */
    function signalledHost() {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fixture = makeInMemoryDeps()
      const signals: string[] = []
      const host = createTsActorHost({ ...fixture.deps,
        onWorkspaceChanging: () => { signals.push('changing') },
        onWorkspaceOpened: () => { signals.push('opened') },
      })
      const write = fixture.deps.fs.writeFile
      const failing = new Set<string>()
      fixture.deps.fs.writeFile = (p: string, text: string) => {
        if (failing.has(p)) throw errno('EACCES')
        write(p, text)
      }
      host.start()
      const done = () => { host.stop(); vi.useRealTimers(); vi.restoreAllMocks() }
      return { ...fixture, host, signals, failing, done }
    }

    /** The ids of the root composition's markers in `dir`'s project.wcpr. */
    const savedMarkers = (vfs: Record<string, string>, dir: string): string[] => {
      const saved = JSON.parse(vfs[`${dir}/project.wcpr`]!)
      return saved.compositions[saved.root_id].markers.map((m: { id: string }) => m.id)
    }

    it.each(['close', 'switch', 'quit'] as const)('%s: no service hears of it, and the project stays open and editable', async (how) => {
      const t = signalledHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        const unsaved = await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        t.signals.length = 0
        const generation = t.host.hybridDeps.importGeneration!()
        t.failing.add(`${dir}/project.wcpr`)
        const attempt = how === 'close' ? t.host.handleInvoke('project_close', {})
          : how === 'switch' ? t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })
          : t.host.shutdown()
        await expect(attempt).rejects.toMatchObject({ code: 'EACCES' })
        expect(t.signals).toEqual([])
        // An import started before the attempt still lands, and new ones start.
        expect(t.host.hybridDeps.importGeneration!()).toBe(generation)
        expect(t.host.hybridDeps.canImport!()).toBe(true)
        expect(t.host.openedProject()).toEqual({ dir })
        expect(t.host.projects.shuttingDown()).toBe(false)
        expect(t.host.hasUnsavedEdits()).toBe(true)
        const after = await t.host.handleInvoke('add_marker', { tUs: 2_000_000 })

        t.failing.clear()
        await t.host.handleInvoke('project_close', {})
        expect(t.signals).toEqual(['changing'])
        expect(savedMarkers(t.vfs, dir)).toEqual(expect.arrayContaining([unsaved, after]))
      } finally { t.done() }
    })

    it('a flush that succeeds signals the change, then the opening', async () => {
      const t = signalledHost()
      try {
        const first = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        await t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })
        t.signals.length = 0
        await t.host.handleInvoke('project_open', { path: first })
        expect(t.signals).toEqual(['changing', 'opened'])
      } finally { t.done() }
    })

    it('an edit made before the switch flushes is in the flush; one made after is refused until the switch settles', async () => {
      const t = signalledHost()
      let release: (() => void) | undefined
      const commit = t.deps.napi.commitWorkspace
      try {
        const first = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        t.deps.napi.commitWorkspace = async (p) => { await new Promise<void>((r) => { release = r }); await commit(p) }
        const opening = t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })
        // The switch has not run yet: this lands in the outgoing project.
        const before = await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        await vi.waitFor(() => expect(release).toBeDefined())
        // Flushed, with the swap still to come: refused, not answered and then dropped.
        await expect(t.host.handleInvoke('add_marker', { tUs: 2_000_000 })).rejects.toMatchObject({ code: 'project_busy' })
        release!()
        await opening
        expect(savedMarkers(t.vfs, first)).toEqual([before])
        await expect(t.host.handleInvoke('add_marker', { tUs: 2_000_000 })).resolves.toEqual(expect.any(String))
      } finally { t.done() }
    })

    it('a folder that is gone does not drop unsaved edits: Close refuses and a quit asks', async () => {
      const t = signalledHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        await t.host.handleInvoke('add_marker', { tUs: 1_000_000 })
        // The folder went away (an unplugged drive, a move in the file manager).
        t.deps.fs.writeFile = () => { throw errno('ENOENT') }
        const exists = t.deps.fs.exists
        t.deps.fs.exists = (p: string) => p !== dir && !p.startsWith(`${dir}/`) && exists(p)
        await expect(t.host.handleInvoke('project_close', {})).rejects.toMatchObject({ code: 'ENOENT' })
        expect(t.host.openedProject()).toEqual({ dir })
        const ask = vi.fn(async () => 'cancel' as const)
        await expect(settleQuitSave({ save: () => t.host.shutdown(), unsaved: () => t.host.hasUnsavedEdits(), ask, discard: () => t.host.abandon() }))
          .resolves.toBe(false)
        expect(ask).toHaveBeenCalledTimes(1)
        expect(t.host.hasUnsavedEdits()).toBe(true)
        expect(t.host.openedProject()).toEqual({ dir })
      } finally { t.done() }
    })

    it.each(['close', 'switch', 'quit'] as const)('%s: a project with nothing unsaved leaves even when its save fails', async (how) => {
      const t = signalledHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        expect(t.host.hasUnsavedEdits()).toBe(false)
        t.signals.length = 0
        t.failing.add(`${dir}/project.wcpr`)
        const attempt = how === 'close' ? t.host.handleInvoke('project_close', {})
          : how === 'switch' ? t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' })
          : t.host.shutdown()
        await expect(attempt).resolves.not.toThrow()
        expect(t.signals[0]).toBe('changing')
        expect(t.host.openedProject()).toEqual(how === 'switch' ? { dir: expect.not.stringMatching(`^${dir}$`) } : null)
      } finally { t.done() }
    })

    it('a change that lands mid-switch, after the workspace moved, is not written into the next folder', async () => {
      const t = signalledHost()
      let resume: (() => void) | undefined
      const commit = t.deps.napi.commitWorkspace
      try {
        const first = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        const MID = '00000000-0000-0000-0000-0000000000ab'
        const item = mediaItemTemplate(MID, 'Video', 4_000_000)
        expect(t.host.actor.dispatch('add_media_item', { media: item }).ok).toBe(true)
        vi.advanceTimersByTime(10 * 60 * 1000)
        expect(t.host.hasUnsavedEdits()).toBe(false)
        // The workspace slot names the next folder; the actor still holds the first project.
        t.deps.napi.commitWorkspace = async (p) => { await commit(p); await new Promise<void>((r) => { resume = r }) }
        const opening = t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Next' }) as Promise<string>
        await vi.waitFor(() => expect(resume).toBeDefined())
        // poolFiles confirming a file of the outgoing project: a write-back `replacing` does not gate.
        expect(t.host.actor.dispatch('set_media_workspace_paths', { media: MID, paths: {
          path_abs: item.path_abs, path_rel: item.path_rel, file_hash_blake3: item.file_hash_blake3, file_size: item.file_size, file_mtime: 1 } }).ok).toBe(true)
        vi.advanceTimersByTime(10 * 60 * 1000)
        resume!()
        const next = await opening
        expect(next).not.toBe(first)
        expect(JSON.parse(t.vfs[`${next}/project.wcpr`]!).metadata.name).toBe('Next')
        // It belonged to the project that left: the next one owes the disk nothing.
        expect(t.host.hasUnsavedEdits()).toBe(false)
      } finally { t.done() }
    })
  })

  it('newWorkspace → project_summary → add_track → project_save round-trip', async () => {
    // Fake timers: autosave cannot write, so only project_save can put the track on disk.
    vi.useFakeTimers()
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      const wsPath = await host.handleInvoke('project_new_workspace', {
        parentFolder: '/projects',
        name: 'test-proj',
        width: 1920,
        height: 1080,
        fpsNum: 30,
        fpsDen: 1,
      }) as string
      expect(wsPath).toBe('/projects/test-proj')
      const projectFile = '/projects/test-proj/project.wcpr'
      const savedTrackIds = () => {
        const saved = JSON.parse(vfs[projectFile]!) as { compositions: Record<string, { tracks: Array<{ id: string }> }>; root_id: string }
        return saved.compositions[saved.root_id].tracks.map((t) => t.id)
      }
      expect(await host.handleInvoke('project_summary', {})).toMatchObject({ name: 'test-proj' })

      const trackId = await host.handleInvoke('add_track', { kind: 'Video', name: 'V1' }) as string
      expect(root(host.actor.snapshot()).tracks.map((t) => t.id)).toContain(trackId)
      expect(savedTrackIds()).not.toContain(trackId)

      await host.handleInvoke('project_save', {})
      expect(savedTrackIds()).toContain(trackId)
    } finally {
      host.stop()
      vi.useRealTimers()
    }
  })

  // The panel's read. Serves the WHOLE stack (limit = the History cap, asked of
  // the actor) — MCP's project://history keeps its own view(100).
  it('project_history_view serves the full stack + checkpoints without dirtying the project', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', { parentFolder: '/projects', name: 'hv', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    await host.handleInvoke('add_track', {})
    const cpId = await host.handleInvoke('project_create_checkpoint', { label: 'cp' }) as string

    const before = host.actor.historyStatus()
    const sentBefore = sent.length
    const view = await host.handleInvoke('project_history_view', {}) as {
      ops: Array<{ op_id: string; label_key: string; entity_labels: unknown[] }>
      cursor: number; len: number; evicted: number
      checkpoints: Array<{ id: string; label: string }>
    }

    // Rows the summary channel does not carry at all, plus the eviction counter.
    expect(view.ops).toHaveLength(view.len)
    expect(view.ops[0].label_key).toBe('history.initial')
    expect(view.cursor).toBe(view.len - 1)
    expect(view.evicted).toBe(0)
    expect(view.checkpoints).toEqual([{ id: cpId, label: 'cp', actor: { kind: 'User' }, created_at: expect.any(String) }])

    // A read: no history movement, no change broadcast.
    expect(host.actor.historyStatus()).toEqual(before)
    expect(sent.length).toBe(sentBefore)
    host.stop()
  })

  it('review_view / review_approve_all serve the Review baseline and announce review:changed', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      type View = { version: { session: number; revision: number; baseline_revision: number }; has_baseline: boolean; unreviewed: Array<{ id: string }>; user: Array<{ id: string }>; user_count: number }
      type Approved = { applied: boolean; view: View }
      expect(await host.handleInvoke('review_view', {})).toMatchObject({ has_baseline: false, unreviewed: [], user: [] })
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      await Promise.resolve()
      // Attribution inside two commits: one coalesced notification.
      expect(sent.filter((s) => s.event === 'review:changed')).toHaveLength(1)
      const view = await host.handleInvoke('review_view', {}) as View
      expect(view).toMatchObject({ has_baseline: true, version: { ...host.publication().version } })
      expect(view.unreviewed).toHaveLength(2)
      const before = host.publication().version
      host.actor.lockHistory('agent at work')
      const historyBefore = host.actor.historyStatus()
      const { applied, view: approved } = await host.handleInvoke('review_approve_all', { version: view.version }) as Approved
      expect(applied).toBe(true)
      expect(approved).toMatchObject({ unreviewed: [], user: [] })
      expect(approved.version.baseline_revision).toBeGreaterThan(view.version.baseline_revision)
      // Approval is not a project write: no publication, no history entry.
      expect(host.publication().version).toEqual(before)
      expect(host.actor.historyStatus()).toEqual(historyBefore)
      await Promise.resolve()
      expect(sent.filter((s) => s.event === 'review:changed').at(-1)?.payload).toEqual({ baseline_revision: approved.version.baseline_revision })
      // Closing accepts silently: nothing to review without an open project.
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      await host.handleInvoke('project_close', {})
      expect(await host.handleInvoke('review_view', {})).toMatchObject({ has_baseline: false, unreviewed: [] })
    } finally { host.stop() }
  })

  it('review_mark_seen marks a range confirmed, recording nothing; a tack opened from a range keeps its changes', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      const red = { layers: [{ t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: { r: 200, g: 0, b: 0, a: 255 } } }] }
      expect(host.mcpCall('add_layers', JSON.stringify(red), 'test-agent').ok).toBe(true)
      const view = await host.handleInvoke('review_view', {}) as ReviewView
      const r = view.ranges[0]!
      const span = { composition_id: r.composition_id, t_start_us: r.t_start_us, t_end_us: r.t_end_us }
      // A mark of the baseline's: allowed under the lock, no history entry.
      host.actor.lockHistory('agent at work')
      const historyBefore = host.actor.historyStatus()
      const marked = await host.handleInvoke('review_mark_seen', { ...span, seen: true }) as ReviewActionResult
      expect(marked.applied).toBe(true)
      expect(marked.view.ranges[0]!.seen).toBe(true)
      expect(marked.view.version).toEqual(view.version)
      expect(marked.view.content_revision).toBeGreaterThan(view.content_revision)
      expect(host.actor.historyStatus()).toEqual(historyBefore)
      host.actor.unlockHistory()
      expect((await host.handleInvoke('review_mark_seen', { ...span, t_start_us: r.t_start_us + 1, seen: true }) as ReviewActionResult).applied).toBe(false)

      const from_range = { t_start_us: r.t_start_us, t_end_us: r.t_end_us }
      const { tack_id } = await host.handleInvoke('agent_tacks_create', { composition_id: r.composition_id, t_us: r.t_start_us, end_t_us: r.t_end_us, text: 'Too red', from_range }) as { tack_id: string }
      const layerChange = r.change_ids.find((id) => id.startsWith('Layer:'))!
      const kept = { class: 'added', t_start_us: r.t_start_us, t_end_us: r.t_end_us, changes: [{ id: layerChange, class: 'added', source: 'agent', details: [{ type: 'length' }] }] }
      expect(host.agent.tacks.views().find((t) => t.id === tack_id)!.review).toMatchObject(kept)
      // Frozen: approving takes the range away, the tack still names it.
      await host.handleInvoke('review_approve_all', { version: (await host.handleInvoke('review_view', {}) as ReviewView).version })
      expect(host.agent.tacks.views().find((t) => t.id === tack_id)!.review).toMatchObject(kept)
      // From a range that is gone: a plain tack about its own place.
      const later = await host.handleInvoke('agent_tacks_create', { composition_id: r.composition_id, t_us: 0, end_t_us: null, text: 'Gone', from_range }) as { tack_id: string }
      expect(host.agent.tacks.views().find((t) => t.id === later.tack_id)!.review).toBeUndefined()
    } finally { host.stop() }
  })

  it('review_revert_all restores the baseline as one recorded commit, refused under the history lock', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      type View = { version: { session: number; revision: number; baseline_revision: number }; unreviewed: Array<{ id: string }> }
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      const view = await host.handleInvoke('review_view', {}) as View
      expect(view.unreviewed).toHaveLength(1)
      host.actor.lockHistory('agent at work')
      const locked = host.actor.historyStatus()
      await expect(host.handleInvoke('review_revert_all', { version: view.version })).rejects.toThrow(/HistoryLocked/)
      expect(host.actor.historyStatus()).toEqual(locked)
      host.actor.unlockHistory()
      const before = host.publication().version
      const len = host.actor.historyStatus().len
      expect(await host.handleInvoke('review_revert_all', { version: view.version })).toMatchObject({ applied: true })
      expect(host.actor.historyStatus().len).toBe(len + 1)
      expect(host.publication().version.revision).toBeGreaterThan(before.revision)
      expect(await host.handleInvoke('review_view', {})).toMatchObject({ unreviewed: [] })
    } finally { host.stop() }
  })

  it('approve all and revert all apply only to the view the user acted on: a commit landing in between does nothing', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      type View = { version: { session: number; revision: number; baseline_revision: number }; unreviewed: Array<{ id: string; keys: string[] }> }
      type Approved = { applied: boolean; view: View }
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      const seen = await host.handleInvoke('review_view', {}) as View
      expect(seen.unreviewed).toHaveLength(1)
      // The agent commits again between what the user saw and the click.
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      const len = host.actor.historyStatus().len
      for (const channel of ['review_approve_all', 'review_revert_all']) {
        const r = await host.handleInvoke(channel, { version: seen.version }) as Approved
        expect(r.applied).toBe(false)
        expect(r.view.unreviewed).toHaveLength(2)
        expect(r.view.version.revision).toBeGreaterThan(seen.version.revision)
      }
      expect(host.actor.historyStatus().len).toBe(len)
      // No version at all is no view the user acted on.
      expect(await host.handleInvoke('review_approve_all', {})).toMatchObject({ applied: false })
      expect(await host.handleInvoke('review_revert_all', {})).toMatchObject({ applied: false })
      const fresh = await host.handleInvoke('review_view', {}) as View
      expect(fresh.version.baseline_revision).toBe(seen.version.baseline_revision + 1)
      // Against the current view it applies.
      const r = await host.handleInvoke('review_approve_all', { version: fresh.version }) as Approved
      expect(r).toMatchObject({ applied: true, view: { unreviewed: [] } })
    } finally { host.stop() }
  })

  it('review_view answers a caller holding the current lists with the version alone', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      type View = { version: unknown; content_revision: number; unreviewed: unknown[] }
      const held = await host.handleInvoke('review_view', {}) as View
      expect(await host.handleInvoke('review_view', { held_content: held.content_revision }))
        .toEqual({ unchanged: true, version: held.version, content_revision: held.content_revision, has_baseline: true, user_count: 0 })
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      const fresh = await host.handleInvoke('review_view', { held_content: held.content_revision }) as View
      expect(fresh.unreviewed).toHaveLength(2)
      expect(fresh.content_revision).toBeGreaterThan(held.content_revision)
    } finally {
      host.stop()
    }
  })

  it('review_view sends the user-only list only when asked, and always its count', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      expect(host.actor.dispatch('add_track', {}).ok).toBe(true)
      expect(await host.handleInvoke('review_view', {})).toMatchObject({ unreviewed: [{}], user: [], user_count: 1 })
      expect(await host.handleInvoke('review_view', { include_user: true })).toMatchObject({ unreviewed: [{}], user: [{}], user_count: 1 })
    } finally { host.stop() }
  })

  it('review_activity_view serves what one activity\'s ops did, and nothing with no project open', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    try {
      await host.handleInvoke('project_new_workspace', publicationProject)
      expect(host.mcpCall('add_track', '{}', 'test-agent').ok).toBe(true)
      const op = host.actor.historyView(1).ops[0].op_id
      const publication = host.publication().version
      expect(await host.handleInvoke('review_activity_view', { history_ids: [op] }))
        .toMatchObject({ available: true, reverted: false, changes: [{ class: 'added', id: expect.stringMatching(/^Track:/) }] })
      // A read: no publication.
      expect(host.publication().version).toEqual(publication)
      expect(await host.handleInvoke('review_activity_view', { history_ids: ['gone', 3] })).toMatchObject({ available: false, changes: [] })
      expect(await host.handleInvoke('review_activity_view', {})).toMatchObject({ available: false })
      await host.handleInvoke('project_close', {})
      expect(await host.handleInvoke('review_activity_view', { history_ids: [op] })).toMatchObject({ available: false, changes: [] })
    } finally { host.stop() }
  })

  it('project_jump_to moves the cursor through the host and broadcasts project:changed', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', { parentFolder: '/projects', name: 'jt', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    await host.handleInvoke('add_track', {})
    await host.handleInvoke('add_track', {})
    const tracksAtHead = root(host.actor.snapshot()).tracks.length
    const changes = () => sent.filter((s) => s.event === 'project:changed').map((s) => s.payload as { publication: { revision: number } })
    const before = changes()

    await host.handleInvoke('project_jump_to', { index: 0 })
    expect(host.actor.historyStatus().cursor).toBe(0)
    expect(root(host.actor.snapshot()).tracks.length).toBe(tracksAtHead - 2)
    const after = changes()
    expect(after).toHaveLength(before.length + 1)
    expect(after.at(-1)!.publication.revision).toBeGreaterThan(before.at(-1)!.publication.revision)

    // Out of range surfaces as a structured refusal on the IPC rejection.
    await expect(host.handleInvoke('project_jump_to', { index: 99 })).rejects.toThrow(/InvalidArgument/)
    host.stop()
  })

  describe('save status', () => {
    /** A host whose writes of `failing` dirs' project.wcpr fail with ENOSPC. */
    function failingHost() {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fixture = makeInMemoryDeps()
      const write = fixture.deps.fs.writeFile
      const failing = new Set<string>()
      fixture.deps.fs.writeFile = (p: string, t: string) => {
        if (failing.has(p)) throw errno('ENOSPC')
        write(p, t)
      }
      const logs: Array<{ level: string; i18n_key?: string; details?: Record<string, unknown> }> = []
      const host = createTsActorHost({ ...fixture.deps, emitLog: (entry) => { logs.push(entry) } })
      host.start()
      const pushes = () => fixture.sent.filter((e) => e.event === SAVE_STATUS_EVENT).map((e) => e.payload as SaveStatus)
      const saveRows = () => logs.filter((e) => e.details?.kind === 'SaveFailing' || e.details?.kind === 'SaveRecovered')
      const maxWaitMs = () => autosaveMaxWaitMs(host.actor.snapshot().settings)
      const done = () => { host.stop(); vi.useRealTimers(); vi.restoreAllMocks() }
      return { ...fixture, host, failing, pushes, saveRows, maxWaitMs, done }
    }

    it('pushes each change, serves the same state on pull, and logs only the two transitions', async () => {
      const t = failingHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        expect(await t.host.handleInvoke(SAVE_STATUS_CHANNEL, {})).toEqual({ state: 'ok', revision: 0 })
        t.failing.add(`${dir}/project.wcpr`)
        await t.host.handleInvoke('add_track', { kind: 'Video', name: 'Unsaved' })
        await vi.advanceTimersByTimeAsync(t.maxWaitMs() * 3)
        expect(t.pushes()).toEqual([expect.objectContaining({ state: 'failing', code: 'ENOSPC', path: `${dir}/project.wcpr`, dir, last_saved_at: null })])
        expect(await t.host.handleInvoke(SAVE_STATUS_CHANNEL, {})).toEqual(t.pushes().at(-1))
        expect(t.saveRows()).toEqual([expect.objectContaining({ level: 'warn', i18n_key: 'log.save_failing' })])

        t.failing.clear()
        await vi.advanceTimersByTimeAsync(t.maxWaitMs())
        expect(t.pushes().map((p) => p.state)).toEqual(['failing', 'ok'])
        expect(await t.host.handleInvoke(SAVE_STATUS_CHANNEL, {})).toEqual(t.pushes().at(-1))
        expect(t.pushes().map((p) => p.revision)).toEqual([1, 2])
        expect(t.saveRows().map((r) => [r.level, r.i18n_key])).toEqual([['warn', 'log.save_failing'], ['info', 'log.save_recovered']])
      } finally { t.done() }
    })

    it('Save As out of a failing folder keeps the edits, withdraws the state and logs no recovery', async () => {
      const t = failingHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        t.failing.add(`${dir}/project.wcpr`)
        await t.host.handleInvoke('add_track', { kind: 'Video', name: 'Unsaved' })
        await vi.advanceTimersByTimeAsync(t.maxWaitMs() * 2)
        expect(t.pushes().map((p) => p.state)).toEqual(['failing'])
        const tracks = rootComposition(t.host.actor.snapshot()).tracks.length

        await t.host.handleInvoke('project_save_as', { path: '/projects/Rescue' })
        const saved = JSON.parse(t.vfs['/projects/Rescue/project.wcpr']!)
        expect(saved.compositions[saved.root_id].tracks).toHaveLength(tracks)
        expect(t.pushes().map((p) => p.state)).toEqual(['failing', 'ok'])
        expect(t.saveRows().map((r) => r.level)).toEqual(['warn'])
      } finally { t.done() }
    })

    it.each(['the open folder', 'another project'] as const)('Save As into %s is refused and leaves the open project, its edits and the target as they were', async (target) => {
      const t = failingHost()
      try {
        const other = await t.host.handleInvoke('project_new_workspace', { ...publicationProject, name: 'Other' }) as string
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        const into = target === 'the open folder' ? dir : other
        const occupant = t.vfs[`${other}/${PROJECT_FILE}`]
        t.failing.add(`${dir}/${PROJECT_FILE}`)
        await t.host.handleInvoke('add_track', { kind: 'Video', name: 'Unsaved' })
        await vi.advanceTimersByTimeAsync(t.maxWaitMs() * 2)
        const before = { opened: t.host.openedProject(), publication: t.host.publication().version, saveState: t.pushes().map((p) => p.state) }

        await expect(t.host.handleInvoke('project_save_as', { path: into }))
          .rejects.toThrow(new WorkspaceFailure({ error: 'ProjectFolderExists' }))
        expect(t.host.openedProject()).toEqual(before.opened)
        expect(t.host.publication().version).toEqual(before.publication)
        expect(t.host.hasUnsavedEdits()).toBe(true)
        expect(t.pushes().map((p) => p.state)).toEqual(before.saveState)
        expect(t.vfs[`${other}/${PROJECT_FILE}`]).toBe(occupant)
      } finally { t.done() }
    })

    it('a quit whose save fails leaves the project open; abandoning it then shuts the gate', async () => {
      const t = failingHost()
      try {
        const dir = await t.host.handleInvoke('project_new_workspace', publicationProject) as string
        t.failing.add(`${dir}/project.wcpr`)
        await t.host.handleInvoke('add_track', { kind: 'Video', name: 'Unsaved' })
        await expect(t.host.shutdown()).rejects.toMatchObject({ code: 'ENOSPC' })
        expect(t.host.openedProject()).toEqual({ dir })
        expect(t.host.projects.shuttingDown()).toBe(false)
        expect(t.host.hasUnsavedEdits()).toBe(true)

        t.host.abandon()
        expect(t.host.openedProject()).toBeNull()
        expect(t.host.projects.shuttingDown()).toBe(true)
        // Nothing more is written: no timer survives to retry.
        t.failing.clear()
        await vi.advanceTimersByTimeAsync(t.maxWaitMs() * 2)
        expect(t.host.hasUnsavedEdits()).toBe(true)
      } finally { t.done() }
    })
  })

  it('project_save with no workspace is a no-op (workspaceDir returns null)', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const files = { ...vfs }
    await expect(host.handleInvoke('project_save', {})).resolves.toBeUndefined()
    expect(vfs).toEqual(files)
    host.stop()
  })

  it('handleInvoke routes a motif channel through runMotifTool (restore_motif_version)', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const motifStore = new UserMotifStore(tempDir('host-motif-'))
    const page = (name: string) => Buffer.from(composeMotifHtml({ id: 'foo', name, version: 1, size: [10, 10], default_duration_s: 1, props_schema: {} }, '<head></head><body></body>'))
    motifStore.addVersion('foo', 1, [{ path: 'index.html', bytes: page('Foo v1') }])
    motifStore.addVersion('foo', 2, [{ path: 'index.html', bytes: page('Foo v2') }])
    const host = createTsActorHost({ ...deps, motifStore, motifBuiltins: [] })
    host.start()
    expect(await host.handleInvoke('restore_motif_version', { motif_id: 'foo', version: 1 })).toMatchObject({ motif_id: 'foo', version: 3 })
    expect(sent.some((s) => s.event === 'motifs:changed')).toBe(true)
    // A project Motif needs a project: the start screen has none.
    await expect(host.handleInvoke('create_motif', { source: { kind: 'empty', name: 'Foo' } })).rejects.toThrow(/No project is open/)
    host.stop()
  })

  it('app_settings_set returns the after-state and emits app_settings:changed', async () => {
    const { deps, sent } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const after = await host.handleInvoke('app_settings_set', { patch: { display_mode: 'AllTracks' } }) as { display_mode: string }
    expect(after.display_mode).toBe('AllTracks')
    expect(sent.some((s) => s.event === 'app_settings:changed' && (s.payload as { display_mode?: string }).display_mode === 'AllTracks')).toBe(true)
    host.stop()
  })

  it('app_settings_get returns the persisted value', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('app_settings_set', { patch: { tail_snap_strength_px: 20 } })
    const got = await host.handleInvoke('app_settings_get', {}) as { tail_snap_strength_px: number }
    expect(got.tail_snap_strength_px).toBe(20)
    host.stop()
  })

  it('workspace_set_current persists the active profile layout and workspace_get reads it back, from a second host too', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const layout = { version: 1, empty: false, dockview: { grid: { root: { type: 'leaf', data: { views: ['preview'] } } } } }
    await host.handleInvoke('workspace_set_current', { current: layout })
    expect(vfs['/cfg/workspaces.json']).toBeDefined()
    const got = await host.handleInvoke('workspace_get', {}) as WorkspaceDocument
    expect(got.activeId).toBe(EDITING_WORKSPACE_ID)
    expect(activeWorkspaceProfile(got).current).toEqual(layout)
    expect(activeWorkspaceProfile(got).saved).toBeNull()
    host.stop()

    // A second host over the same workspace store serves the same current.
    const restart = createTsActorHost(deps)
    restart.start()
    const afterRestart = await restart.handleInvoke('workspace_get', {}) as WorkspaceDocument
    expect(activeWorkspaceProfile(afterRestart).current).toEqual(layout)
    restart.stop()
  })

  it('workspace profile CRUD (save-as / switch / save / delete) is served to a second host over the same store', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()

    // Save As from the live Editing arrangement → a custom profile becomes active.
    const cutLayout = { version: 1, empty: false, dockview: { grid: { root: { type: 'leaf', data: { views: ['timeline'] } } } } }
    const created = await host.handleInvoke('workspace_create_profile', { name: 'Cutting', current: cutLayout }) as WorkspaceDocument
    expect(created.profiles.map((p) => p.name)).toEqual(['Editing', 'Cutting'])
    const cutId = created.activeId
    expect(cutId).not.toBe(EDITING_WORKSPACE_ID)

    // Edit the custom current, then Save promotes it to the reset baseline.
    await host.handleInvoke('workspace_set_current', { current: { version: 1, empty: true, dockview: null } })
    const saved = await host.handleInvoke('workspace_save_baseline', {}) as WorkspaceDocument
    expect(activeWorkspaceProfile(saved).saved).toEqual({ version: 1, empty: true, dockview: null })

    // Switch back to Editing.
    const switched = await host.handleInvoke('workspace_set_active', { id: EDITING_WORKSPACE_ID }) as WorkspaceDocument
    expect(switched.activeId).toBe(EDITING_WORKSPACE_ID)
    host.stop()

    // A second host: the custom profile + its baseline + the active selection are served.
    const restart = createTsActorHost(deps)
    restart.start()
    const afterRestart = await restart.handleInvoke('workspace_get', {}) as WorkspaceDocument
    expect(afterRestart.activeId).toBe(EDITING_WORKSPACE_ID)
    const cutting = afterRestart.profiles.find((p) => p.id === cutId)!
    expect(cutting.name).toBe('Cutting')
    expect(cutting.saved).toEqual({ version: 1, empty: true, dockview: null })

    // Deleting the custom profile leaves just Editing.
    const deleted = await restart.handleInvoke('workspace_delete_profile', { id: cutId }) as WorkspaceDocument
    expect(deleted.profiles.map((p) => p.id)).toEqual([EDITING_WORKSPACE_ID])
    restart.stop()
  })

  it('workspace_set_current does not dirty the Project or its undo history', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', { parentFolder: '/projects', name: 'ws', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    const before = await host.handleInvoke('project_summary', {}) as unknown
    const historyBefore = host.actor.historyStatus()

    await host.handleInvoke('workspace_set_current', { current: { version: 1, empty: true, dockview: null } })

    const after = await host.handleInvoke('project_summary', {}) as unknown
    expect(after).toEqual(before)
    expect(host.actor.historyStatus()).toEqual(historyBefore)
    host.stop()
  })

  it('view_state_set persists to <workspace>/view.json and view_state_get reads it back', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', { parentFolder: '/projects', name: 'vs', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    const tabs = [{ composition_id: 'comp-g1', anchor_layer_id: 'ref-g1', px_per_sec: 200, scroll_left_px: 320 }]
    await host.handleInvoke('view_state_set', { state: { composition_tabs: tabs, active_composition_id: 'comp-g1', track_heights: { t1: 64 }, expanded_tracks: ['t1'] } })
    expect(vfs['/projects/vs/view.json']).toBeDefined()
    const got = await host.handleInvoke('view_state_get', {}) as ViewState
    expect(got.composition_tabs).toEqual(tabs)
    expect(got.active_composition_id).toBe('comp-g1')
    expect(got.track_heights.t1).toBe(64)
    expect(got.expanded_tracks).toEqual(['t1'])
    host.stop()
  })

  it('pre-workspace: view_state_get returns defaults and view_state_set is a no-op', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const got = await host.handleInvoke('view_state_get', {}) as ViewState
    expect(got).toEqual(viewStateDefaults())
    await host.handleInvoke('view_state_set', { state: { ...viewStateDefaults(), active_composition_id: 'comp-g1' } })
    expect(Object.keys(vfs).some((k) => k.endsWith('view.json'))).toBe(false)
    host.stop()
  })

  it('export_settings_set persists to <workspace>/export.json and export_settings_get reads it back', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('project_new_workspace', { parentFolder: '/projects', name: 'es', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    const value = { codec: 'av1', quality: 'high', resolution: '1080p' }
    await host.handleInvoke('export_settings_set', { settings: value })
    expect(vfs['/projects/es/export.json']).toBeDefined()
    const got = await host.handleInvoke('export_settings_get', {})
    expect(got).toEqual(value)
    host.stop()
  })

  it('pre-workspace: export_settings_get returns null and export_settings_set is a no-op', async () => {
    const { deps, vfs } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    const got = await host.handleInvoke('export_settings_get', {})
    expect(got).toBeNull()
    await host.handleInvoke('export_settings_set', { settings: { codec: 'h264' } })
    expect(Object.keys(vfs).some((k) => k.endsWith('export.json'))).toBe(false)
    host.stop()
  })

  it('keybindings_set persists and keybindings_get reads it back', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('keybindings_set', { action: 'undo', keys: ['Mod+Z', 'F3'] })
    const got = await host.handleInvoke('keybindings_get', {}) as Record<string, string[]>
    expect(got['undo']).toEqual(['Mod+Z', 'F3'])
    host.stop()
  })

  it('keybindings_reset_all clears all overrides', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('keybindings_set', { action: 'undo', keys: ['F3'] })
    await host.handleInvoke('keybindings_reset_all', {})
    const got = await host.handleInvoke('keybindings_get', {}) as Record<string, string[]>
    expect(got).toEqual({})
    host.stop()
  })

  it('keybindings empty keys (explicitly unbound) round-trips through the host', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('keybindings_set', { action: 'undo', keys: [] })
    const got = await host.handleInvoke('keybindings_get', {}) as Record<string, string[]>
    expect('undo' in got).toBe(true)
    expect(got['undo']).toEqual([])
    host.stop()
  })

  it('recents_set_reopen_on_launch persists and recents_get_reopen_on_launch reads it back', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    await host.handleInvoke('recents_set_reopen_on_launch', { value: true })
    const got = await host.handleInvoke('recents_get_reopen_on_launch', {})
    expect(got).toBe(true)
    host.stop()
  })

  it('recents_most_recent returns the newest entry', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    deps.recents!.push('/proj/older', 'older')
    deps.recents!.push('/proj/newer', 'newer')
    expect(await host.handleInvoke('recents_most_recent', {})).toMatchObject({ name: 'newer' })
    host.stop()
  })

  it('recents_last_new_project_parent returns null then persists after setLastNewProjectParent', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    expect(await host.handleInvoke('recents_last_new_project_parent', {})).toBeNull()
    deps.recents!.setLastNewProjectParent('/my/projects')
    expect(await host.handleInvoke('recents_last_new_project_parent', {})).toBe('/my/projects')
    host.stop()
  })

  it('recents_remove drops an entry pushed via the store push method', async () => {
    const { deps } = makeInMemoryDeps()
    const host = createTsActorHost(deps)
    host.start()
    deps.recents!.push('/proj/a', 'a')
    deps.recents!.push('/proj/b', 'b')
    await host.handleInvoke('recents_remove', { path: '/proj/a' })
    const got = await host.handleInvoke('recents_list', {}) as Array<{ name: string }>
    expect(got.length).toBe(1)
    expect(got[0]!.name).toBe('b')
    host.stop()
  })

  describe('createTsActorHost — project Motifs', () => {
    const page = (name: string, body: string) => Buffer.from(composeMotifHtml({ id: 'lower', name, version: 1, size: [10, 10], default_duration_s: 1, props_schema: {} },
      `<html><head></head><body><script>motif.define({frame(t){ /* ${body} */ }})</script></body></html>`))

    /** A host whose open project's Motifs are in a temp folder, with library
     *  Motif `lower`; `busy` refuses writes as an export does, and `exportEnds`
     *  plays an export's end. With `trust`, the machine's trust record is
     *  wired as the app wires it; without, every revision is trusted. */
    function motifHost(options: { trust?: boolean } = {}) {
      const fixture = makeInMemoryDeps()
      const root = mkdtempSync(nodePath.join(tmpdir(), 'host-project-motifs-'))
      const motifStore = new UserMotifStore(nodePath.join(root, 'library'))
      motifStore.addVersion('lower', 1, normalize([{ path: 'index.html', bytes: page('Lower', 'v1') }], 'lower', 1).files)
      const project = new ProjectMotifStore(nodePath.join(root, 'Film'), { revisions: motifStore.revisions })
      const trustFile = nodePath.join(motifStore.root(), TRUST_FILE)
      const motifTrust = options.trust ? new MotifTrust(trustFile, () => libraryRevisions(motifStore, [])) : undefined
      const motifResolver = new MotifResolver(motifStore, [], motifTrust ?? ALL_TRUSTED)
      if (motifTrust) motifResolver.onRevisionSeen((_id, revision, cause, base) => motifTrust.seen(revision, cause, base))
      motifResolver.setProject(project)
      let agentsTold = 0
      let revoked = 0
      let busy = false
      const idle: Array<() => void> = []
      const exportJobs = {
        assertWritable: () => { if (busy) throw new ExportJobError('export_busy', 'An export is active') },
        onIdle: (listener: () => void) => { idle.push(listener); return () => {} },
        workspaceSettled: () => {},
      } as unknown as ExportJobs
      const host = createTsActorHost({ ...fixture.deps, motifStore, motifBuiltins: [], motifResolver, exportJobs,
        ...(motifTrust ? { motifTrust } : {}), onTrustRevoked: () => { revoked++ }, mcpResourcesChanged: () => { agentsTold++ } })
      return {
        ...fixture, host, project, root, motifResolver, motifTrust, trustFile,
        setBusy: (value: boolean) => { busy = value },
        exportEnds: () => { busy = false; for (const listener of idle) listener() },
        told: () => fixture.sent.filter((s) => s.event === 'motifs:changed').length,
        agentsTold: () => agentsTold,
        revoked: () => revoked,
        close: () => { host.stop(); motifTrust?.flush(); rmSync(root, { recursive: true, force: true }) },
      }
    }

    /** Opens a project holding Motif `card` as another machine's project
     *  holds it: its folder and table entry, found as the project becomes
     *  the open one. Answers its revision. */
    async function receivedCard(m: ReturnType<typeof motifHost>, body = 'received'): Promise<string> {
      await m.host.handleInvoke('project_new_workspace', publicationProject)
      mkdirSync(m.project.folder('card'), { recursive: true })
      writeFileSync(nodePath.join(m.project.folder('card'), 'index.html'), page('Card', body))
      const revision = m.project.status('card').revision!
      expect(m.host.actor.dispatch('set_project_motif', { motif_id: 'card', uid: newLineage(), revision, from: null }).ok).toBe(true)
      m.motifResolver.setProject(new ProjectMotifStore(nodePath.join(m.root, 'Film')))
      return revision
    }
    const session = (m: ReturnType<typeof motifHost>) => sessionView(m.host) as { project: { trusted: boolean } | null; motifs: { untrusted: unknown[] } }

    it('asks to trust a project holding a Motif received from another machine, and runs it once the user trusts what they were shown', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        const revision = await receivedCard(m)
        const untrusted = { motif_id: 'card', status: 'untrusted', revision, diagnostic: 'not trusted on this machine' }
        expect(m.host.unavailableMotifs()).toEqual([untrusted])
        expect(session(m).project).toMatchObject({ trusted: false })
        expect(session(m).motifs).toMatchObject({ untrusted: [{ motif_id: 'card', revision }] })
        expect(() => m.motifResolver.gate('card')).toThrow(/not trusted/)
        const summary = await m.host.handleInvoke('project_trust_summary', {}) as Record<string, unknown>
        expect(summary).toMatchObject({ trusted: false, dismissed: false, prompt: true,
          motifs: [{ motif_id: 'card', name: 'Card', revision, summary: { files: 1, scripts: [{ path: 'index.html' }] } }] })
        expect(typeof summary.project).toBe('string')
        const quick = await m.host.handleInvoke('project_trust_summary', { summaries: false }) as { motifs: Record<string, unknown>[] }
        expect(quick.motifs).toEqual([{ motif_id: 'card', name: 'Card', revision }])

        // Trust is the machine's, not the project's: it is taken during an export.
        m.setBusy(true)
        const [told, agentsTold] = [m.told(), m.agentsTold()]
        expect(await m.host.handleInvoke('trust_project', { revisions: { card: revision } })).toEqual({ trusted: true })
        expect(m.told(), 'the catalog reads trust again').toBe(told + 1)
        expect(m.agentsTold(), 'agents read trust again').toBe(agentsTold + 1)
        expect(m.motifResolver.gate('card').revision).toBe(revision)
        expect(m.host.unavailableMotifs()).toEqual([])
        expect(session(m).project).toMatchObject({ trusted: true })
        expect(await m.host.handleInvoke('project_trust_summary', {})).toMatchObject({ trusted: true, prompt: false, motifs: [] })
        // The folder is trusted, not the revision: no revision is recorded.
        expect(new MotifTrust(m.trustFile, () => []).trusted(revision)).toBe(false)
        // Untrusting would retire the hosts the export draws on: refused.
        await expect(m.host.handleInvoke('untrust_project', {})).rejects.toThrow(/export/i)
        expect(session(m).project).toMatchObject({ trusted: true })
        expect(m.revoked()).toBe(0)
      } finally { m.close() }
    })

    it('trusts nothing when the Motifs shown are not the ones that may not run now', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        const revision = await receivedCard(m)
        const refused = async (revisions: Record<string, string>, why: string) => {
          await expect(m.host.handleInvoke('trust_project', { revisions }), why).rejects.toThrow(/revision conflict/)
          expect(m.host.unavailableMotifs(), why).toEqual([expect.objectContaining({ motif_id: 'card', status: 'untrusted' })])
          expect(session(m).project, why).toMatchObject({ trusted: false })
        }
        await refused({ card: 'f'.repeat(64) }, 'a revision the folder no longer holds')
        await refused({}, 'a Motif not shown')
        await refused({ card: revision, lower: 'f'.repeat(64) }, 'a Motif shown that runs already')
      } finally { m.close() }
    })

    it('trusts a project with no Motif that may not run from an empty list', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        await m.host.handleInvoke('project_new_workspace', publicationProject)
        mkdirSync(nodePath.join(m.root, 'Film'), { recursive: true })
        expect(await m.host.handleInvoke('project_trust_summary', {})).toMatchObject({ trusted: false, prompt: false, motifs: [] })
        expect(await m.host.handleInvoke('trust_project', { revisions: {} })).toEqual({ trusted: true })
        expect(session(m).project).toMatchObject({ trusted: true })
      } finally { m.close() }
    })

    it('remembers Later for the folder: the question is not asked again, and nothing runs', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        await receivedCard(m)
        expect(await m.host.handleInvoke('dismiss_project_trust', {})).toEqual({ dismissed: true })
        expect(await m.host.handleInvoke('dismiss_project_trust', {})).toEqual({ dismissed: true })
        expect(await m.host.handleInvoke('project_trust_summary', { summaries: false })).toMatchObject({ trusted: false, dismissed: true, prompt: false, motifs: [{ motif_id: 'card' }] })
        expect(m.motifResolver.resolve('card').status).toBe('untrusted')
      } finally { m.close() }
    })

    it('stops running what only the folder made trusted when the user stops trusting it, retiring the hosts that rendered it', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        const revision = await receivedCard(m)
        await m.host.handleInvoke('trust_project', { revisions: { card: revision } })
        const [told, revoked] = [m.told(), m.revoked()]
        expect(await m.host.handleInvoke('untrust_project', {})).toEqual({ trusted: false })
        expect(m.revoked(), 'capture hosts retired').toBe(revoked + 1)
        expect(m.told()).toBe(told + 1)
        expect(m.motifResolver.resolve('card').status).toBe('untrusted')
        expect(session(m).project).toMatchObject({ trusted: false })
        expect(await m.host.handleInvoke('project_trust_summary', { summaries: false }), 'the question stays put off').toMatchObject({ dismissed: true, prompt: false })
      } finally { m.close() }
    })

    it('refuses the project trust channels with no project open', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        for (const [name, args] of [['project_trust_summary', {}], ['trust_project', { revisions: {} }], ['untrust_project', {}], ['dismiss_project_trust', {}]] as const)
          await expect(m.host.handleInvoke(name, args), name).rejects.toThrow(/No project is open/)
      } finally { m.close() }
    })

    it('reads an edit made on disk while the project is open as trusted on every surface, before the watcher hears it', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        await m.host.handleInvoke('project_new_workspace', publicationProject)
        expect(m.host.actor.command('add_motif', { motifId: 'lower', tStartUs: 0 }).ok).toBe(true)
        // An agent's own file write; `motifFolderChanged` has not run.
        writeFileSync(nodePath.join(m.project.folder('lower'), 'index.html'), page('Lower', 'edited'))
        const written = m.project.status('lower').revision!
        expect(m.host.actor.snapshot().motifs.lower!.revision).not.toBe(written)
        const rows = await m.host.handleInvoke('list_motifs', { group: 'project' }) as Array<Record<string, unknown>>
        expect(rows.find((r) => r.id === 'lower')).toMatchObject({ status: 'ok', revision: written })
        expect(await m.host.handleInvoke('read_motif', { motif_id: 'lower' })).toMatchObject({ status: 'ok', revision: written })
        expect(m.host.unavailableMotifs()).toEqual([])
        expect(m.motifResolver.gate('lower').revision).toBe(written)
      } finally { m.close() }
    })

    it('grants no trust from a read: a folder found at the open stays untrusted on every surface while the table records a trusted revision', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        await m.host.handleInvoke('project_new_workspace', publicationProject)
        expect(m.host.actor.command('add_motif', { motifId: 'lower', tStartUs: 0 }).ok).toBe(true)
        const placed = m.host.actor.snapshot().motifs.lower!.revision!
        // The project as received: its table records the trusted placed
        // revision, its folder other bytes.
        writeFileSync(nodePath.join(m.project.folder('lower'), 'index.html'), page('Lower', 'received'))
        const received = new ProjectMotifStore(nodePath.join(m.root, 'Film'))
        m.motifResolver.setProject(received)
        const revision = received.status('lower').revision!
        // As many other folders found at the open as the found set keeps.
        for (let n = 0; n < FOUND_KEPT; n++) m.motifTrust!.seen(`${n}`.padStart(64, '0'), 'opened', null)
        expect(m.host.actor.snapshot().motifs.lower!.revision).toBe(placed)
        const rows = await m.host.handleInvoke('list_motifs', { group: 'project' }) as Array<Record<string, unknown>>
        expect(rows.find((r) => r.id === 'lower')).toMatchObject({ status: 'untrusted', revision })
        expect(await m.host.handleInvoke('read_motif', { motif_id: 'lower' })).toMatchObject({ status: 'untrusted', revision })
        expect(sessionView(m.host).motifs).toMatchObject({ untrusted: [{ motif_id: 'lower', revision }] })
        expect(m.host.unavailableMotifs()).toEqual([expect.objectContaining({ motif_id: 'lower', status: 'untrusted' })])
        expect(m.motifResolver.resolve('lower').status).toBe('untrusted')
        expect(m.motifTrust!.trusted(revision)).toBe(false)
      } finally { m.close() }
    })

    it('reads the trust dialog\'s summary of a revision once', async () => {
      const m = motifHost({ trust: true })
      m.host.start()
      try {
        await receivedCard(m, 'summarised once')
        const first = await m.host.handleInvoke('project_trust_summary', {})
        const snapshot = vi.spyOn(m.motifResolver.project()!, 'snapshot')
        expect(await m.host.handleInvoke('project_trust_summary', {})).toEqual(first)
        expect(snapshot).not.toHaveBeenCalled()
      } finally { m.close() }
    })

    it('tells the renderer the catalog changed with each commit that changes the Motif table', async () => {
      const m = motifHost()
      m.host.start()
      try {
        const before = m.told()
        const r = m.host.actor.mcpCall('add_layers', JSON.stringify({ layers: [{ t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'motif', motif_id: 'lower' } }] }))
        expect(r.ok).toBe(true)
        // The placing commit: the renderer re-pulls its catalog and finds `lower`.
        expect(m.told()).toBe(before + 1)
        expect(m.host.actor.dispatch('undo', {}).ok).toBe(true)
        expect(m.told()).toBe(before + 2)
        // A commit that leaves the table as it is tells nothing.
        await m.host.handleInvoke('add_marker', { tUs: 0 })
        expect(m.told()).toBe(before + 2)
      } finally { m.close() }
    })

    it('records a Motif folder edited during an export once the export ends', () => {
      const m = motifHost()
      m.host.start()
      try {
        expect(m.host.actor.command('add_motif', { motifId: 'lower', tStartUs: 0 }).ok).toBe(true)
        writeFileSync(nodePath.join(m.project.folder('lower'), 'index.html'), page('Lower', 'edited'))
        const edited = m.project.status('lower')
        m.setBusy(true)
        m.host.motifFolderChanged('lower', edited)
        expect(m.host.actor.snapshot().motifs.lower!.revision).not.toBe(edited.revision)
        m.exportEnds()
        expect(m.host.actor.snapshot().motifs.lower!.revision).toBe(edited.revision)
      } finally { m.close() }
    })
  })
})

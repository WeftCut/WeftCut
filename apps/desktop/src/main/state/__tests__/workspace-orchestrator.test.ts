import { describe, it, expect, vi } from 'vitest'
import { WorkspaceFailure } from '../../../shared/workspaceErrors'
import { openProject, projectFolderOf, saveProjectAs, newWorkspace, makeEnqueueDerivatives, type OrchestratorDeps, type OrchestratorFs, type WorkspaceNapi } from '../workspace-orchestrator'
import { CommandFailure } from '../errors'
import { serializeProjectToJson } from '../persistence'
import { LEGACY_PROJECT_FILE, PROJECT_FILE } from '../../../shared/projectFile'
import { DEFAULT_GITIGNORE } from '../projectContent'
import { canonicalize } from '../canonical'
import { serializeProject, type GridRepair } from '../serialize'
import { applyAddLayer, colorParams } from '../mutations/add'
import { blankProject, SCHEMA_VERSION } from '../model'
import type { MediaItem } from '../model'
import { seededGen } from '../ids'
import { root } from './fixtures/project'
import { errno, memAtomicIo, type MemAtomicIo } from './fixtures/memAtomicIo'
import { ATOMIC_TEMP_SUFFIX, writeFileAtomic } from '../../atomicWrite'
import { parseProjectPath } from '../../../shared/projectPath'

const posixJoin = (...p: string[]) => p.join('/')

/** In-memory fs fake: a flat path→contents map. */
function memFs(seed: Record<string, string> = {}): OrchestratorFs & { files: Map<string, string>; dirs: Set<string> } {
  const files = new Map<string, string>(Object.entries(seed))
  const dirs = new Set<string>()
  return {
    files, dirs,
    exists: (p) => files.has(p) || dirs.has(p),
    readFile: (p) => { const t = files.get(p); if (t === undefined) throw new Error(`ENOENT ${p}`); return t },
    writeFile: (p, t) => { files.set(p, t) },
    mkdirp: (d) => { dirs.add(d) },
    rm: vi.fn((p) => { files.delete(p) }),
    rename: (a, b) => { const t = files.get(a); if (t === undefined) throw new Error(`ENOENT ${a}`); files.delete(a); files.set(b, t) },
  }
}

function deps(over: Partial<OrchestratorDeps> = {}): OrchestratorDeps & { calls: string[] } {
  const calls: string[] = []
  const napi: WorkspaceNapi = {
    commitWorkspace: vi.fn(async (p) => { calls.push(`commit:${p}`) }),
    pushRecent: vi.fn((p, n) => { calls.push(`recent:${p}:${n}`) }),
    setLastNewProjectParent: vi.fn((p) => { calls.push(`parent:${p}`) }),
    enqueueJobsForMedia: vi.fn((_json) => {}),
  }
  const actor = {
    replaceState: vi.fn((_p: unknown) => { calls.push('replaceState') }),
    snapshot: vi.fn(() => blankProject(seededGen(), 'snap')),
    dispatch: vi.fn(() => ({ ok: true as const, value: null })),
  }
  return { actor, napi, fs: memFs(), join: posixJoin, idGen: seededGen(), calls, ...over } as OrchestratorDeps & { calls: string[] }
}

describe('openProject', () => {
  const project = blankProject(seededGen(), 'Demo')
  const projectJson = serializeProjectToJson(project)

  it('refuses ProjectFolderMissing when the folder is absent', async () => {
    const d = deps()
    await expect(openProject(d, '/ws')).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectFolderMissing' }))
  })

  it('refuses NotProjectFolder when project.wcpr is absent', async () => {
    const d = deps({ fs: memFs() }); (d.fs as any).dirs.add('/ws')
    await expect(openProject(d, '/ws')).rejects.toThrow(new WorkspaceFailure({ error: 'NotProjectFolder' }))
  })

  it('lets the schema gate refusal through untouched', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: JSON.stringify({ schema_version: 999 }) }); fs.dirs.add('/ws')
    await expect(openProject(deps({ fs }), '/ws')).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectSchemaTooNew', found: 999, supported: SCHEMA_VERSION }))
  })

  it('validates the loaded project before replacing the current cache session', async () => {
    const invalid = structuredClone(project)
    root(invalid).width = 0
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: serializeProjectToJson(invalid) }); fs.dirs.add('/ws')
    const d = deps({ fs })
    await expect(openProject(d, '/ws')).rejects.toMatchObject({ err: { error: 'ProjectInvalid' } })
    expect(d.napi.commitWorkspace).not.toHaveBeenCalled()
    expect(d.actor.replaceState).not.toHaveBeenCalled()
  })

  it('refuses ProjectFileUnreadable on a corrupt project.wcpr, keeping the parser prose as detail', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: '{not json' }); fs.dirs.add('/ws')
    // Only the code is asserted: the prose is V8's, and pinning it here would
    // make an engine bump a test failure.
    await expect(openProject(deps({ fs }), '/ws')).rejects.toThrow(/"error":"ProjectFileUnreadable"/)
  })

  it('commits the workspace BEFORE replaceState, pushes recent AFTER', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: projectJson }); fs.dirs.add('/ws')
    const d = deps({ fs })
    await openProject(d, '/ws')
    expect(d.calls).toEqual(['commit:/ws', 'replaceState', 'recent:/ws:Demo'])
    expect(d.actor.replaceState).toHaveBeenCalledOnce()
  })

  describe('a folder from 0.8, holding project.json', () => {
    const legacy = `/ws/${LEGACY_PROJECT_FILE}`
    const current = `/ws/${PROJECT_FILE}`

    it('opens, its file renamed to the project file before the workspace is committed', async () => {
      const fs = memFs({ [legacy]: projectJson }); fs.dirs.add('/ws')
      const d = deps({ fs })
      const rename = fs.rename
      fs.rename = (a, b) => { d.calls.push(`rename:${a}->${b}`); rename(a, b) }
      await openProject(d, '/ws')
      expect(d.calls).toEqual([`rename:${legacy}->${current}`, 'commit:/ws', 'replaceState', 'recent:/ws:Demo'])
      expect(fs.files.get(current)).toBe(projectJson)
      expect(fs.files.has(legacy)).toBe(false)
    })

    it('is left alone when the folder also holds the project file, which is the one read', async () => {
      const other = serializeProjectToJson(blankProject(seededGen(), 'Older'))
      const fs = memFs({ [current]: projectJson, [legacy]: other }); fs.dirs.add('/ws')
      const d = deps({ fs })
      await openProject(d, '/ws')
      expect(d.calls).toContain('recent:/ws:Demo')
      expect(fs.files.get(legacy)).toBe(other)
    })

    it('refuses the open and swaps nothing when the rename fails', async () => {
      const fs = memFs({ [legacy]: projectJson }); fs.dirs.add('/ws')
      fs.rename = () => { throw new Error('EACCES') }
      const d = deps({ fs })
      await expect(openProject(d, '/ws')).rejects.toMatchObject({ err: { error: 'ProjectFileUnreadable' } })
      expect(d.calls).toEqual([])
      expect(fs.files.get(legacy)).toBe(projectJson)
    })
  })

  it('does not push recent and propagates the error when replaceState throws', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: projectJson }); fs.dirs.add('/ws')
    const d = deps({ fs })
    d.actor.replaceState = vi.fn(() => { throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'DuplicateLayerId', layer: 'l1' } }) })
    // Retranslated, not propagated — the launch surface has no project mirror to
    // resolve the refusal's uuids against, so the structure is kept as `detail`
    // for the log and the copy stays generic.
    await expect(openProject(d, '/ws')).rejects.toThrow(new WorkspaceFailure({
      error: 'ProjectInvalid',
      detail: JSON.stringify({ error: 'ValidationFailed', detail: { rule: 'DuplicateLayerId', layer: 'l1' } }),
    }))
    expect(d.napi.pushRecent).not.toHaveBeenCalled()
  })

  // ── Load-time grid repair report ───────────────────────────────────────────
  /** A saved project whose only clip ends 1 µs below frame 90 at 30/1 — the shape
   *  `parseProject`'s load pass repairs on the way in. */
  function offGridJson(): string {
    const g = seededGen()
    const p = blankProject(g, 'Demo')
    applyAddLayer(p, g, root(p).tracks[0].id, colorParams({ r: 255, g: 0, b: 0, a: 255 }, 16, 9), 0, 2_000_000)
    const wire = serializeProject(p) as any
    wire.compositions[wire.root_id].tracks[0].layers[0].t_end_us = 2_999_999
    return JSON.stringify(wire)
  }

  it('reports a load-time grid repair AFTER the workspace commit and BEFORE the state swap', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: offGridJson() }); fs.dirs.add('/ws')
    const reports: GridRepair[][] = []
    const d = deps({ fs })
    d.onGridRepair = (r) => { reports.push([...r]); d.calls.push('gridLog') }
    await openProject(d, '/ws')
    // The parse happens before commitWorkspace, but commitWorkspace ROTATES the
    // per-workspace LogBus — so emitting where the repair happened would drop the row
    // into the doomed pre-open bus. It is captured and replayed here instead. Before
    // replaceState, so a swap that still fails validation leaves the diagnostic behind.
    expect(d.calls).toEqual(['commit:/ws', 'gridLog', 'replaceState', 'recent:/ws:Demo'])
    expect(reports[0]).toContainEqual({ entity: 'Layer', id: expect.any(String), field: 't_end_us', from: 2_999_999, to: 3_000_000 })
  })

  it('does not report when the loaded project needs no repair', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: projectJson }); fs.dirs.add('/ws')
    const d = deps({ fs })
    const onGridRepair = vi.fn()
    d.onGridRepair = onGridRepair
    await openProject(d, '/ws')
    expect(onGridRepair).not.toHaveBeenCalled()
  })

  it('never lets a throwing onGridRepair abort the open', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: offGridJson() }); fs.dirs.add('/ws')
    const d = deps({ fs, onGridRepair: () => { throw new Error('emit failed') } })
    await expect(openProject(d, '/ws')).resolves.toBeUndefined()
    expect(d.actor.replaceState).toHaveBeenCalledOnce()
  })

  const managedItem: MediaItem = {
    id: 'm1', label: null,
    path_abs: '/elsewhere/电子榨菜.mp3', path_rel: parseProjectPath('Media/电子榨菜.mp3'), kind: 'Audio',
    metadata: { duration_us: 1_000_000 }, file_hash_blake3: 'b3:AAAA', file_size: 4, file_mtime: 1,
    imported_at: '2026-01-01T00:00:00Z',
    decode_route: { route: 'bypass' },
    conform_path: null, waveform_path: null, thumbnails_dir: null,
  }
  const managedJson = serializeProjectToJson({ ...project, media_pool: { m1: managedItem } })

  it('relinks a mangled media filename when the relink dep is present, and logs via onRelink', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: managedJson }); fs.dirs.add('/ws')
    // The workspace copy survived the transfer under a garbled name —
    // "电子榨菜"'s UTF-8 bytes decoded as GBK, the real flag-less-zip artifact.
    const disk = new Map([['/ws/Media/鐢靛瓙姒ㄨ彍.mp3', 'AAAA']])
    const relink = {
      fs: {
        exists: (p: string) => disk.has(p),
        walk: (d: string) => [...disk.keys()].filter((p) => p.startsWith(d + '/'))
          .map((p) => ({ segments: p.slice(d.length + 1).split('/'), abs: p, size: disk.get(p)!.length })),
        statFile: (p: string) => (disk.has(p) ? { size: disk.get(p)!.length, mtimeSecs: 9 } : null),
        rename: (from: string, to: string) => { disk.set(to, disk.get(from)!); disk.delete(from) },
      },
      hashFile: async (p: string) => `b3:${disk.get(p) ?? ''}`,
      platform: 'linux' as const,
    }
    const reports: unknown[] = []
    let swapped: any
    const d = deps({ fs, relink })
    // Pushes into d.calls so the emit's position in the open sequence is assertable.
    d.onRelink = (r) => { reports.push(r); d.calls.push('relinkLog') }
    d.actor.replaceState = vi.fn((p) => { swapped = p; d.calls.push('replaceState') })
    await openProject(d, '/ws')
    expect(swapped.media_pool.m1.path_abs).toBe('/ws/Media/电子榨菜.mp3')  // healed + renamed back
    expect(disk.has('/ws/Media/电子榨菜.mp3')).toBe(true)
    expect(reports).toHaveLength(1)
    // The report emits after the commit and the state swap, never during the heal.
    expect(d.calls).toEqual(['commit:/ws', 'replaceState', 'relinkLog', 'recent:/ws:Demo'])
  })

  it('never lets a throwing onRelink abort the open', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: managedJson }); fs.dirs.add('/ws')
    const disk = new Map([['/ws/Media/鐢靛瓙姒ㄨ彍.mp3', 'AAAA']])
    const relink = {
      fs: {
        exists: (p: string) => disk.has(p),
        walk: (d: string) => [...disk.keys()].filter((p) => p.startsWith(d + '/'))
          .map((p) => ({ segments: p.slice(d.length + 1).split('/'), abs: p, size: disk.get(p)!.length })),
        statFile: (p: string) => (disk.has(p) ? { size: disk.get(p)!.length, mtimeSecs: 9 } : null),
        rename: (from: string, to: string) => { disk.set(to, disk.get(from)!); disk.delete(from) },
      },
      hashFile: async (p: string) => `b3:${disk.get(p) ?? ''}`,
      platform: 'linux' as const,
    }
    const d = deps({ fs, relink, onRelink: () => { throw new Error('emit failed') } })
    await openProject(d, '/ws')
    expect(d.actor.replaceState).toHaveBeenCalledOnce()
    expect(d.napi.pushRecent).toHaveBeenCalledOnce()
  })

  it('opens the un-healed project when the relink pass itself throws', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: managedJson }); fs.dirs.add('/ws')
    const relink = {
      fs: { exists: (): boolean => { throw new Error('boom') }, walk: () => [], statFile: () => null, rename: () => {} },
      hashFile: async () => '',
    }
    const reports: unknown[] = []
    const d = deps({ fs, relink, onRelink: (r) => reports.push(r) })
    await openProject(d, '/ws')
    expect(d.actor.replaceState).toHaveBeenCalledOnce()
    expect(reports).toHaveLength(0)
  })

  it('preserves quick proxy files for recipe validation and reuse by hydration', async () => {
    const quickProxyPath = '/ws/Cache/quick/m1.mp4'
    const item: MediaItem = {
      id: 'm1', label: null,
      path_abs: '/ws/Media/clip.mp4', path_rel: null, kind: 'Video',
      metadata: { duration_us: 1_000_000 }, file_hash_blake3: 'deadbeef', file_size: 0, file_mtime: 0,
      imported_at: '2026-01-01T00:00:00Z',
      decode_route: { route: 'direct-export', quick_proxy: quickProxyPath },
      conform_path: null, waveform_path: null, thumbnails_dir: null,
    }
    const withProxy = { ...project, media_pool: { m1: item } }
    const json = serializeProjectToJson(withProxy)
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: json, [quickProxyPath]: 'proxy bytes' }); fs.dirs.add('/ws')
    const d = deps({ fs })
    // The project file holds no derivative path: the cache's hydration answers it.
    d.napi.hydrateDerivatives = vi.fn(async () => JSON.stringify({ m1: { quick_proxy_landed: quickProxyPath } }))
    await openProject(d, '/ws')
    expect(fs.files.get(quickProxyPath)).toBe('proxy bytes')
    const installed = vi.mocked(d.actor.replaceState).mock.calls[0][0] as { media_pool: Record<string, MediaItem> }
    expect(installed.media_pool.m1.decode_route).toEqual({ route: 'direct-export', quick_proxy: quickProxyPath })
  })

  it('runs the injected enqueueDerivatives after replaceState', async () => {
    const fs = memFs({ [`/ws/${PROJECT_FILE}`]: projectJson }); fs.dirs.add('/ws')
    const d = deps({ fs })
    d.enqueueDerivatives = () => { d.calls.push('enqueue') }
    await openProject(d, '/ws')
    expect(d.calls).toEqual(['commit:/ws', 'replaceState', 'recent:/ws:Demo', 'enqueue'])
  })
})

describe('projectFolderOf', () => {
  it('names the same folder for a project folder and the project file in it', () => {
    expect(projectFolderOf(`/home/u/Film/${PROJECT_FILE}`, 'linux')).toBe('/home/u/Film')
    expect(projectFolderOf('/home/u/Film', 'linux')).toBe('/home/u/Film')
    expect(projectFolderOf(`C:\\Users\\u\\Film\\${PROJECT_FILE}`, 'win32')).toBe('C:\\Users\\u\\Film')
  })

  it("takes a 0.8 folder's project.json as its project file", () => {
    expect(projectFolderOf(`/home/u/Film/${LEGACY_PROJECT_FILE}`, 'darwin')).toBe('/home/u/Film')
  })

  it('leaves any other path as the folder to open, which the open then refuses', () => {
    expect(projectFolderOf('/home/u/Film/notes.json', 'linux')).toBe('/home/u/Film/notes.json')
  })
})

describe('saveProjectAs', () => {
  it('snapshots, writes project.wcpr under the dir, commits workspace, pushes recent', async () => {
    const d = deps()
    await saveProjectAs(d, '/out')
    expect((d.fs as any).dirs.has('/out')).toBe(true)
    expect((d.fs as any).files.get(`/out/${PROJECT_FILE}`)).toContain('"schema_version"')
    expect(d.calls).toEqual(['commit:/out', 'recent:/out:snap']) // snapshot() name is 'snap'
    expect(d.actor.replaceState).not.toHaveBeenCalled()           // save-as never swaps state
  })

  const withMotifs = () => {
    const project = blankProject(seededGen(), 'snap')
    const entry = { uid: '00000000-0000-4000-8000-000000000001', revision: 'r', from: null }
    return { ...project, motifs: { 'lower-third': entry, 'title-card': entry } }
  }

  it('copies every Motif folder the table names from the open project before writing project.wcpr', async () => {
    const order: string[] = []
    const fs = memFs()
    const writeFile = fs.writeFile
    fs.writeFile = (p, t) => { order.push(`write:${p}`); writeFile(p, t) }
    const copyMotifs = vi.fn((from: string, to: string, ids: readonly string[]) => { order.push(`copy:${from}->${to}:${ids.join(',')}`) })
    const d = deps({ fs, copyMotifs, actor: { replaceState: vi.fn(), snapshot: vi.fn(withMotifs), dispatch: vi.fn(() => ({ ok: true as const, value: null })) } })
    await saveProjectAs(d, '/out', '/ws')
    expect(order).toEqual(['copy:/ws->/out:lower-third,title-card', 'write:/out/.gitignore', `write:/out/${PROJECT_FILE}`])
  })

  it('fails without writing project.wcpr when a Motif folder cannot be copied', async () => {
    const fs = memFs()
    const copyMotifs = vi.fn(() => { throw new Error('EACCES') })
    const carryTrust = vi.fn()
    const d = deps({ fs, copyMotifs, carryTrust, actor: { replaceState: vi.fn(), snapshot: vi.fn(withMotifs), dispatch: vi.fn(() => ({ ok: true as const, value: null })) } })
    await expect(saveProjectAs(d, '/out', '/ws')).rejects.toThrow('EACCES')
    expect(fs.files.has(`/out/${PROJECT_FILE}`)).toBe(false)
    expect(d.calls).toEqual([])
    expect(carryTrust, 'a failed copy carries no trust').not.toHaveBeenCalled()
  })

  it('carries the open folder\'s trust to the new folder after the copy, before the commit makes it the open project', async () => {
    const d = deps({ copyMotifs: vi.fn(), actor: { replaceState: vi.fn(), snapshot: vi.fn(withMotifs), dispatch: vi.fn(() => ({ ok: true as const, value: null })) } })
    const carryTrust = vi.fn((from: string, to: string) => { d.calls.push(`trust:${from}->${to}`) })
    d.carryTrust = carryTrust
    await saveProjectAs(d, '/out', '/ws')
    expect(d.calls.slice(0, 2)).toEqual(['trust:/ws->/out', 'commit:/out'])
  })

  describe('refuses a target that already exists, as New project does', () => {
    /** The open project at `/ws` and whatever `seed` puts on disk; records
     *  every write, folder made, Motif copy and project-content access. */
    function occupied(seed: (fs: ReturnType<typeof memFs>) => void) {
      const fs = memFs({ [`/ws/${PROJECT_FILE}`]: '{"open":"project"}' })
      fs.dirs.add('/ws')
      seed(fs)
      const before = new Map(fs.files)
      const touched: string[] = []
      const writeFile = fs.writeFile, mkdirp = fs.mkdirp
      fs.writeFile = (p, t) => { touched.push(`write:${p}`); writeFile(p, t) }
      fs.mkdirp = (dir) => { touched.push(`mkdirp:${dir}`); mkdirp(dir) }
      const copyMotifs = vi.fn(() => { touched.push('copyMotifs') })
      const carryTrust = vi.fn(() => { touched.push('carryTrust') })
      const contentFs = new Proxy({}, { get: (_target, method) => { touched.push(`content:${String(method)}`); return vi.fn() } }) as NonNullable<OrchestratorDeps['contentFs']>
      const d = deps({ fs, copyMotifs, carryTrust, contentFs, actor: { replaceState: vi.fn(), snapshot: vi.fn(withMotifs), dispatch: vi.fn(() => ({ ok: true as const, value: null })) } })
      return { d, fs, before, touched }
    }

    it.each([
      ['another project', '/other', (fs: ReturnType<typeof memFs>) => { fs.dirs.add('/other'); fs.files.set(`/other/${PROJECT_FILE}`, '{"other":"project"}'); fs.files.set('/other/Media/clip.mp4', 'bytes') }],
      ['a folder of other files', '/other', (fs: ReturnType<typeof memFs>) => { fs.dirs.add('/other'); fs.files.set('/other/notes.txt', 'mine') }],
      ['an empty folder', '/other', (fs: ReturnType<typeof memFs>) => { fs.dirs.add('/other') }],
      ['a file', '/other', (fs: ReturnType<typeof memFs>) => { fs.files.set('/other', 'a file') }],
      ['the open folder itself', '/ws', () => {}],
    ])('%s: nothing is written, copied or committed', async (_what, target, seed) => {
      const { d, fs, before, touched } = occupied(seed)
      await expect(saveProjectAs(d, target, '/ws')).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectFolderExists' }))
      expect(touched).toEqual([])
      expect(fs.files).toEqual(before)
      expect(d.calls).toEqual([])
      expect(d.actor.dispatch).not.toHaveBeenCalled()
    })

    it('a folder inside the install folder: refused before anything is written, copied or committed', async () => {
      const { d, fs, before, touched } = occupied(() => {})
      d.installFolder = '/app'
      await expect(saveProjectAs(d, '/app/Saves/Copy', '/ws')).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectInInstallFolder', install_folder: '/app' }))
      expect(touched).toEqual([])
      expect(fs.files).toEqual(before)
      expect(d.calls).toEqual([])
    })
  })
})

describe('newWorkspace', () => {
  const args = { parentFolder: '/parent', name: 'Fresh', width: 1280, height: 720, fpsNum: 24, fpsDen: 1 }

  it('rejects an empty name', async () => {
    await expect(newWorkspace(deps(), { ...args, name: '  ' })).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectNameRequired' }))
  })
  it('rejects a zero canvas/fps', async () => {
    const bad = new WorkspaceFailure({ error: 'InvalidCanvasPreset' })
    await expect(newWorkspace(deps(), { ...args, width: 0 })).rejects.toThrow(bad)
    await expect(newWorkspace(deps(), { ...args, fpsDen: 0 })).rejects.toThrow(bad)
  })
  // The renderer's IPC call is untyped once it arrives, so a field can be missing.
  it('rejects a missing or fractional canvas/fps field before it writes anything', async () => {
    const bad = new WorkspaceFailure({ error: 'InvalidCanvasPreset' })
    for (const field of ['width', 'height', 'fpsNum', 'fpsDen'] as const) for (const value of [undefined, 29.97]) {
      const d = deps()
      await expect(newWorkspace(d, { ...args, [field]: value })).rejects.toThrow(bad)
      expect((d.fs as any).files.size).toBe(0)
      expect(d.calls).toEqual([])
    }
  })
  it('rejects an existing target folder', async () => {
    const fs = memFs(); fs.dirs.add('/parent/Fresh')
    await expect(newWorkspace(deps({ fs }), args)).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectFolderExists' }))
  })
  it('refuses a parent inside the install folder before writing anything', async () => {
    const d = deps({ installFolder: '/parent' })
    await expect(newWorkspace(d, args)).rejects.toThrow(new WorkspaceFailure({ error: 'ProjectInInstallFolder', install_folder: '/parent' }))
    expect((d.fs as any).files.size).toBe(0)
    expect(d.calls).toEqual([])
  })
  it('creates a project at an n/1001 rate', async () => {
    const d = deps()
    await newWorkspace(d, { ...args, fpsNum: 30000, fpsDen: 1001 })
    const written = JSON.parse((d.fs as any).files.get(`/parent/Fresh/${PROJECT_FILE}`))
    expect(root(written).fps).toEqual({ num: 30000, den: 1001 })
  })
  it('writes a blank project with the canvas preset, commits, swaps, pushes recent + parent', async () => {
    const d = deps()
    const out = await newWorkspace(d, args)
    expect(out).toBe('/parent/Fresh')
    const written = JSON.parse((d.fs as any).files.get(`/parent/Fresh/${PROJECT_FILE}`))
    expect(root(written)).toMatchObject({ width: 1280, height: 720, fps: { num: 24, den: 1 } })
    expect((d.fs as any).files.get('/parent/Fresh/.gitignore')).toBe(DEFAULT_GITIGNORE)
    expect(d.calls).toEqual(['commit:/parent/Fresh', 'replaceState', 'recent:/parent/Fresh:Fresh', 'parent:/parent'])
  })
})

/** OrchestratorFs whose writeFile is the production atomic write over an
 *  in-memory io, so a test can fail one step of it. */
function atomicMemFs(io: MemAtomicIo): OrchestratorFs & { files: Map<string, string>; dirs: Set<string> } {
  const fs = memFs()
  const { files } = io
  return {
    ...fs, files,
    exists: (p) => files.has(p) || fs.dirs.has(p),
    readFile: (p) => { const t = files.get(p); if (t === undefined) throw new Error(`ENOENT ${p}`); return t },
    writeFile: (p, t) => writeFileAtomic(io, p, t),
    rm: (p) => { files.delete(p) },
  }
}

describe('project.wcpr writes go through the atomic replacement', () => {
  const args = { parentFolder: '/parent', name: 'Fresh', width: 1280, height: 720, fpsNum: 24, fpsDen: 1 }

  it.each(['write', 'fsync', 'rename'] as const)(
    'save-as failing at %s leaves no project file in the new folder and commits nothing',
    async (step) => {
      const io = memAtomicIo()
      const d = deps({ fs: atomicMemFs(io) })
      const failure = errno('ENOSPC')
      io.fail(step, failure)
      await expect(saveProjectAs(d, '/out')).rejects.toBe(failure)
      expect(io.files.has(`/out/${PROJECT_FILE}`)).toBe(false)
      expect(io.files.has(`/out/${PROJECT_FILE}${ATOMIC_TEMP_SUFFIX}`)).toBe(false)
      expect(d.calls).toEqual([])
    },
  )

  it('save-as puts the project file in place by renaming a complete temp file', async () => {
    const io = memAtomicIo()
    const d = deps({ fs: atomicMemFs(io) })
    await saveProjectAs(d, '/out')
    expect(JSON.parse(io.files.get(`/out/${PROJECT_FILE}`)!).metadata.name).toBe('snap')
    expect(io.log).toContain('rename')
    expect(io.files.has(`/out/${PROJECT_FILE}${ATOMIC_TEMP_SUFFIX}`)).toBe(false)
  })

  it.each(['write', 'fsync', 'rename'] as const)(
    'a new project failing at %s leaves no project file and swaps nothing',
    async (step) => {
      const io = memAtomicIo()
      const d = deps({ fs: atomicMemFs(io) })
      const failure = errno('ENOSPC')
      io.fail(step, failure)
      await expect(newWorkspace(d, args)).rejects.toBe(failure)
      expect([...io.files.keys()]).toEqual([])
      expect(d.calls).toEqual([])
    },
  )
})

describe('makeEnqueueDerivatives', () => {
  it('serializes the media pool values and calls the napi once', () => {
    const calls: string[] = []
    const enqueue = makeEnqueueDerivatives({ enqueueJobsForMedia: (json) => { calls.push(json) } })
    const project = blankProject(seededGen(), 'D')
    const item = (id: string, hash: string): MediaItem => ({ id, label: null, path_abs: `/ws/Media/${id}`, path_rel: parseProjectPath(`Media/${id}`), kind: 'Video',
      metadata: { duration_us: 1 }, file_hash_blake3: hash, file_size: 1, file_mtime: 1, imported_at: '2026-01-01T00:00:00Z',
      decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null })
    const settled = '00000000-0000-0000-0000-0000000000aa', importing = '00000000-0000-0000-0000-0000000000bb'
    project.media_pool = { [settled]: item(settled, 'h'), [importing]: item(importing, 'pending-1') }
    enqueue(project)
    expect(calls).toHaveLength(1)
    const wire = serializeProject(project) as { media_pool: Record<string, unknown> }
    expect(JSON.parse(calls[0])).toEqual([wire.media_pool[settled]])
  })

  // A derivative regenerated from a file that no longer holds the item's
  // bytes would be cached under them.
  it('enqueues only the items whose file still holds their bytes', async () => {
    const calls: string[] = []
    const project = blankProject(seededGen(), 'D')
    const item = (id: string): MediaItem => ({ id, label: null, path_abs: `/ws/Media/${id}`, path_rel: parseProjectPath(`Media/${id}`), kind: 'Video',
      metadata: { duration_us: 1 }, file_hash_blake3: 'h', file_size: 1, file_mtime: 1, imported_at: '2026-01-01T00:00:00Z',
      decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null })
    const held = '00000000-0000-0000-0000-0000000000aa', changed = '00000000-0000-0000-0000-0000000000bb'
    project.media_pool = { [held]: item(held), [changed]: item(changed) }
    // The held item goes as its current record: a read confirmed a new mtime.
    makeEnqueueDerivatives({ enqueueJobsForMedia: (json) => { calls.push(json) } },
      async (m) => (m.id === held ? { ...m, file_mtime: 9 } : null))(project)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls.flatMap(c => (JSON.parse(c) as MediaItem[]).map(m => [m.id, m.file_mtime]))).toEqual([[held, 9]])
  })
})

describe('round-trip: new → save → open is state-identical', () => {
  it('reopens to the same serialized project', async () => {
    // shared in-memory fs so save writes and open reads the same map
    const fs = memFs()
    // capture what newWorkspace replaceState'd, and what openProject replaceState's
    let created: any, reopened: any
    const dNew = deps({ fs }); dNew.actor.replaceState = vi.fn((p) => { created = p })
    const out = await newWorkspace(dNew, { parentFolder: '/p', name: 'RT', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    // save the created project as a new folder (snapshot returns it)
    const dSave = deps({ fs }); dSave.actor.snapshot = vi.fn(() => created)
    const copy = '/p/RT copy'
    await saveProjectAs(dSave, copy, out)
    // reopen
    const dOpen = deps({ fs }); dOpen.actor.replaceState = vi.fn((p) => { reopened = p })
    await openProject(dOpen, copy)
    expect(JSON.stringify(canonicalize(serializeProject(reopened))))
      .toBe(JSON.stringify(canonicalize(serializeProject(created))))
  })
})

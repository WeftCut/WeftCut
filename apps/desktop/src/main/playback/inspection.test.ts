import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createActor } from '../state/actor'
import { seededGen } from '../state/ids'
import { blankProject, rootComposition } from '../state/model'
import { mediaItemTemplate } from '../state/mutations/media'
import { hydratePerformanceSettings } from '../../shared/performance-settings'
import { configureResources, resourceSnapshot } from '../resources'
import { resourceAllocation } from '../../shared/resource-policy'
import { HW_BUDGET_EXCEEDED } from '../../shared/ipc'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { previewGpuBudget, reservePreviewDecoder } from '../previewGpuBudget'
import { reserveVideo } from './budget'
import { DecodePathMemory } from './decode-path'
import { sameVideo, videoSnapshot } from './snapshot'
import { videoInspection } from './inspection'
import { nativeWorker, videoPaths, type VideoFrameReport } from './worker'

function fixture(quickProxy?: string) {
  const idGen = seededGen()
  const initial = blankProject(idGen, 'Clip')
  const root = rootComposition(initial)
  root.width = 320
  root.height = 240
  const media = mediaItemTemplate(idGen(), 'Video', 2_000_000)
  if (quickProxy) media.decode_route = { route: 'direct-export', quick_proxy: quickProxy }
  media.path_abs = join(import.meta.dirname, '../../../fixtures/media/tiny.mp4')
  media.metadata.video = { width: 320, height: 240, pix_fmt: 'yuv420p', codec: 'h264' }
  initial.media_pool[media.id] = media
  const actor = createActor({ initial, idGen })
  const add = actor.dispatch('add_layer', {
    track: root.tracks[0].id, kind: 'video', media: media.id,
    src_in_us: 0, src_out_us: 1_000_000, t_start_us: 0, t_end_us: 1_000_000,
  })
  if (!add.ok) throw Error(JSON.stringify(add.error))
  const trim = () => expect(actor.dispatch('trim_layer', { layer: add.value, edge: 'in', new_t_us: 500_000 }).ok).toBe(true)
  const report = vi.fn<(frame: VideoFrameReport | null) => void>()
  const playhead = async () => ({ root_id: root.id, composition_id: root.id, t_us: 0 })
  const resolveHardware = async () => ({ lane: null, device: null, ok: false, reason: 'unavailable' })
  return { actor, trim, report, playhead, probe: vi.fn(async () => null), media,
    transport: 'planes' as const, resolveHardware }
}

afterEach(() => {
  hydratePerformanceSettings(undefined)
  expect(previewGpuBudget.snapshot().sessions.used).toBe(0)
  expect(gpuBufferBudget.snapshot().used_bytes).toBe(0)
})

it('rolls back partial admission against the same slots as Pixi', () => {
  hydratePerformanceSettings({ preview_gpu_sessions: 2 })
  const existing = reservePreviewDecoder('preview', 320, 240, 3)
  try {
    const before = previewGpuBudget.snapshot()
    const buffers = gpuBufferBudget.snapshot()
    expect(() => reserveVideo({ type: 'plan', width: 640, height: 480, inputs: [[320,240],[320,240]] })).toThrow(HW_BUDGET_EXCEEDED)
    expect(previewGpuBudget.snapshot()).toEqual(before)
    expect(gpuBufferBudget.snapshot()).toEqual(buffers)
  } finally { existing.release() }
})

it('refuses a target that would overflow the shared buffer ledger and releases both inputs', () => {
  expect(() => reserveVideo({ type: 'plan', width: gpuBufferBudget.snapshot().limit_bytes, height: 1, inputs: [[320,240],[320,240]] })).toThrow(HW_BUDGET_EXCEEDED)
})

it('names the staged proxy path and leaves image items without a decode path', async () => {
  const { actor, media } = fixture()
  const p = structuredClone(actor.snapshot())
  const item = p.media_pool[media.id]
  item.decode_route = { route: 'direct-export', quick_proxy: '/preview.mp4' }
  p.settings.prefer_proxies = true
  p.settings.proxy_overrides[media.id] = false
  const signal = new AbortController().signal
  const probe = vi.fn(async () => ({ width: 160, height: 120, pix_fmt: 'yuv420p', codec: 'h264' }))
  const resolveHardware = vi.fn(async (_request: { path: string; classKey: string }) => ({ lane: 'nvdec' as const, device: null, ok: true as const, reason: null }))
  const original = await videoSnapshot(p, probe, signal, 'planes', resolveHardware, new DecodePathMemory())
  expect(original?.paths[media.id]).toBe(item.path_abs)
  expect(probe).not.toHaveBeenCalled()
  delete p.settings.proxy_overrides[media.id]
  const packet = await videoSnapshot(p, probe, signal, 'planes', resolveHardware, new DecodePathMemory())
  expect(probe).toHaveBeenCalledWith('/preview.mp4')
  expect(packet?.paths[media.id]).toBe('/preview.mp4')
  expect(packet?.project.media_pool[media.id]).toMatchObject({
    metadata: { video: { width: 160, height: 120 } }, preview_extent: { width: 320, height: 240 },
    decode_path: { lane: 'nvdec' },
  })
  expect(resolveHardware.mock.lastCall?.[0].path).toBe('/preview.mp4')
  expect(item.metadata.video?.width).toBe(320)
  expect(await videoSnapshot(p,async () => null,signal, 'planes', resolveHardware, new DecodePathMemory())).toBeNull()
})

it('ignores audio-only and timeline metadata changes but invalidates a picture edit', () => {
  const { actor } = fixture()
  const before = actor.snapshot()
  const after = structuredClone(before)
  const track = rootComposition(after).tracks[0]
  track.muted = !track.muted
  track.label = 'Renamed'
  expect(sameVideo(before, after)).toBe(true)
  track.layers[0].t_start_us += 100_000
  expect(sameVideo(before, after)).toBe(false)
})

it('keeps the decoder on derivative updates until its selected path changes', () => {
  const { actor, media } = fixture()
  const before = actor.snapshot()
  const item = { ...before.media_pool[media.id], thumbnails_dir: '/thumbs' }
  const next = { ...before, media_pool: { [media.id]: item } }
  expect(sameVideo(before, next)).toBe(true)
  item.decode_route = { route: 'direct-export', quick_proxy: '/quick.mp4' }
  expect(sameVideo(before, next)).toBe(true)
  next.settings = { ...before.settings, prefer_proxies: true }
  expect(sameVideo(before, next)).toBe(false)
  next.settings = before.settings
  item.path_abs = '/replacement.mp4'
  expect(sameVideo(before, next)).toBe(false)
})

function gate() {
  let resolve!: () => void
  const wait = new Promise<void>(done => { resolve = done })
  return { wait, resolve }
}

it('discards a stale render and joins its owner before opening the unsaved edit', async () => {
  const deps = fixture()
  const started = gate()
  const complete = gate()
  const events: string[] = []
  const open = vi.fn(async () => {
    events.push('open')
    return {
      close: async () => { events.push('close') },
      inspect: async (positionUs:number): Promise<VideoFrameReport> => {
        started.resolve()
        await complete.wait
        return { type: 'frame', positionUs, renderUs: 0, sources: [] }
      },
    }
  })
  const host = videoInspection({ ...deps, open })
  const initial = host.resume()
  await started.wait
  deps.trim()
  const updated = host.inspect(700_000)
  complete.resolve()
  await Promise.all([initial,updated])
  expect(events).toEqual(['open','close','open'])
  expect(deps.report).toHaveBeenCalledTimes(1)
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ positionUs: 700_000 }))
  await host.suspend()
  expect(deps.actor.dispatch('undo',{}).ok).toBe(true)
  await host.inspect(0)
  expect(open).toHaveBeenCalledTimes(2)
  await host.dispose()
})

it('discards an open that resolves after a workspace switch', async () => {
  const deps = fixture()
  const started = gate()
  const release = gate()
  const close = vi.fn(async () => {})
  const host = videoInspection({ ...deps, open: async () => {
    started.resolve()
    await release.wait
    return { close, inspect: vi.fn() }
  } })
  const opening = host.resume()
  await started.wait
  const closed = host.dispose()
  release.resolve()
  await Promise.all([opening,closed])
  expect(close).toHaveBeenCalledOnce()
  expect(deps.report).not.toHaveBeenCalled()
})

it('reuses the worker across unrelated settings and retires it when the selected proxy changes', async () => {
  const deps = fixture('/quick.mp4')
  const close = vi.fn(async () => {})
  const open = vi.fn(async () => ({
    close,
    inspect: async (positionUs: number): Promise<VideoFrameReport> => ({ type: 'frame', positionUs, renderUs: 0, sources: [] }),
  }))
  const host = videoInspection({ ...deps, open, probe: async () => deps.media.metadata.video ?? null })
  await host.resume()
  expect(deps.actor.dispatch('update_project_settings', { patch: { auto_pair_audio_on_import: false } }).ok).toBe(true)
  await host.inspect(0)
  expect(open).toHaveBeenCalledOnce()
  expect(deps.actor.dispatch('update_project_settings', { patch: { prefer_proxies: true } }).ok).toBe(true)
  await host.inspect(0)
  expect(close).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledTimes(2)
  await host.dispose()
})

it('coalesces queued requests and discards a late frame even within one revision', async () => {
  const deps = fixture()
  const started = gate()
  const complete = gate()
  const inspect = vi.fn(async (positionUs: number): Promise<VideoFrameReport> => {
    started.resolve()
    await complete.wait
    return { type: 'frame', positionUs, renderUs: 0, sources: [] }
  })
  const host = videoInspection({ ...deps, open: async () => ({ inspect, close: async () => {} }) })
  void host.resume()
  await started.wait
  void host.inspect(100_000)
  const last = host.inspect(200_000)
  complete.resolve()
  await last
  expect(inspect.mock.calls).toEqual([[0], [200_000]])
  expect(deps.report).toHaveBeenCalledOnce()
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ positionUs: 200_000 }))
  await host.dispose()
})

it('closes a failed launch without claiming a decoder', async () => {
  const deps = fixture()
  const signal = new AbortController().signal
  const packet = await videoSnapshot(deps.actor.snapshot(), deps.probe, signal, deps.transport, deps.resolveHardware, new DecodePathMemory())
  await expect(nativeWorker(join(import.meta.dirname, 'missing-worker'), '')(packet!, signal)).rejects.toThrow()
})

it.runIf(process.env.WEFTCUT_NATIVE_VIDEO === '1')(
  'renders the live actor, unsaved trim and undo through the native worker under a single slot', async () => {
    configureResources(resourceAllocation())
    const baseline = resourceSnapshot().reserved_mib
    hydratePerformanceSettings({ preview_gpu_sessions: 1 })
    const deps = fixture()
    const desktop = join(import.meta.dirname, '../../..')
    const { binary, dlls } = videoPaths(desktop)
    const open = nativeWorker(binary, dlls)
    const signal = new AbortController().signal
  const packet = await videoSnapshot(deps.actor.snapshot(), deps.probe, signal, deps.transport, deps.resolveHardware, new DecodePathMemory())
    const offline = { ...packet!, paths: { [deps.media.id]: join(desktop,'fixtures/media/offline.mp4') } }
    await expect(open(offline,signal)).rejects.toThrow()
    expect(resourceSnapshot().reserved_mib).toBe(baseline)
    expect(previewGpuBudget.snapshot().sessions.used).toBe(0)
    const host = videoInspection({ ...deps, open })
    try {
      await host.resume()
      expect(deps.report).toHaveBeenLastCalledWith(expect.objectContaining({ sources: [expect.objectContaining({ ptsUs: 0 })] }))
      expect(previewGpuBudget.snapshot().sessions.used).toBe(1)
      expect(resourceSnapshot().reserved_mib).toBeGreaterThan(baseline)
      await host.inspect(66_667)
      expect(deps.report).toHaveBeenLastCalledWith(expect.objectContaining({ sources: [expect.objectContaining({ ptsUs: 66_666 })] }))
      const updated = gate()
      deps.report.mockImplementationOnce(updated.resolve)
      deps.trim()
      await updated.wait
      expect(deps.report).toHaveBeenLastCalledWith(expect.objectContaining({ sources: [] }))
      expect(deps.actor.dispatch('undo',{}).ok).toBe(true)
      await host.inspect(0)
      expect(deps.report).toHaveBeenLastCalledWith(expect.objectContaining({ sources: [expect.objectContaining({ ptsUs: 0 })] }))
    } finally { await host.dispose() }
    expect(resourceSnapshot().reserved_mib).toBe(baseline)
  },
)

it('projects reachable Groups and invalidates a nested image replacement without probing video proxies', async () => {
  const deps = fixture()
  const { actor, media, probe } = deps
  const project = structuredClone(actor.snapshot())
  const root = rootComposition(project)
  const inner = structuredClone(root)
  inner.id = 'inner'
  project.compositions.inner = inner
  project.compositions.unused = { ...structuredClone(inner), id: 'unused' }
  const layer = root.tracks[0].layers[0]
  const video = layer.params
  if (video.kind !== 'VideoClip') throw Error('Expected video fixture')
  layer.params = { kind: 'CompositionRef', composition: inner.id, src_in_us: 0, src_out_us: 1_000_000,
    transform: video.transform, opacity: video.opacity, blend_mode: 'Normal' }
  const image = project.media_pool[media.id]
  image.kind = 'Image'
  image.path_abs = '/picture.png'
  image.metadata.duration_us = null
  inner.tracks[0].layers[0].params = { kind: 'ImageOverlay', media: media.id, transform: video.transform,
    opacity: video.opacity, blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0, graphic_role: null }
  const signal = new AbortController().signal
  const packet = await videoSnapshot(project, probe, signal, 'planes', deps.resolveHardware, new DecodePathMemory())
  expect(Object.keys(packet!.project.compositions).sort()).toEqual([root.id, inner.id].sort())
  expect(packet?.paths[media.id]).toBe(image.path_abs)
  expect(packet?.project.media_pool[media.id]).not.toHaveProperty('decode_path')
  expect(probe).not.toHaveBeenCalled()
  const next = structuredClone(project)
  next.compositions.unused.width++
  expect(sameVideo(project, next)).toBe(true)
  next.compositions.inner.width++
  expect(sameVideo(project, next)).toBe(false)
  next.compositions.inner.width--
  next.media_pool[media.id].path_abs = '/replacement.png'
  expect(sameVideo(project, next)).toBe(false)
  image.metadata.container_format = 'apng'
  const animated = await videoSnapshot(project, probe, signal, 'planes', deps.resolveHardware, new DecodePathMemory())
  expect(animated?.project.media_pool[media.id]).toMatchObject({ animated: true })
  expect(animated?.project.media_pool[media.id]).not.toHaveProperty('version')
  expect(animated?.project.media_pool[media.id]).not.toHaveProperty('metadata.duration_us')
  expect(animated?.project.media_pool[media.id]).not.toHaveProperty('metadata.container_format')
})

it('accounts for intermediate targets even with no video decoder and releases them on close', () => {
  const plan = { type: 'plan' as const, width: 320, height: 240, inputs: [], sceneBytes: 320 * 240 * 8 }
  const { grant, release } = reserveVideo(plan)
  try {
    expect(grant.decoders).toBe(0)
    expect(grant.textureBytes).toBe(plan.width * plan.height * (4 + 8) + plan.sceneBytes)
    expect(gpuBufferBudget.snapshot().used_bytes).toBe(grant.textureBytes)
  } finally { release() }
  expect(() => reserveVideo({ ...plan, sceneBytes: gpuBufferBudget.snapshot().limit_bytes })).toThrow(HW_BUDGET_EXCEEDED)
})

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { ViewerPicture } from '../../shared/nativeViewer'
import { NATIVE_VIEWER_OUTPUTS } from '../../shared/tuning'
import { hydratePerformanceSettings } from '../../shared/performance-settings'
import { resourceAllocation } from '../../shared/resource-policy'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { loadMotifNative } from '../motif/native'
import { previewGpuBudget } from '../previewGpuBudget'
import { configureResources } from '../resources'
import { viewerCredits, type Plan } from './budget'
import { videoPaths } from './worker'
import { residentWorker } from './resident'
import { DecodePathMemory } from './decode-path'
import type { VideoSnapshot } from './snapshot'

const fakeWorker = vi.hoisted(() => ({ child: undefined as unknown }))
vi.mock('./worker', async importOriginal => {
  const actual = await importOriginal<typeof import('./worker')>()
  return {
    ...actual,
    spawnVideo: (...args: Parameters<typeof actual.spawnVideo>) =>
      (fakeWorker.child as ReturnType<typeof actual.spawnVideo> | undefined) ?? actual.spawnVideo(...args),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  fakeWorker.child = undefined
  hydratePerformanceSettings(undefined)
  expect(previewGpuBudget.snapshot().sessions.used).toBe(0)
  expect(gpuBufferBudget.snapshot().used_bytes).toBe(0)
})

it('charges only live cursors and rolls back a partial overlapping request', () => {
  hydratePerformanceSettings({ preview_gpu_sessions: 2 })
  const credits = viewerCredits()
  const plan: Plan = { type: 'plan', width: 320, height: 240, inputs: [[320,240],[320,240],[320,240]] }
  try {
    credits.reconcile(plan, [0], 4)
    expect(credits.acquire([1, 2])).toBe(false)
    expect(credits.acquire([0], true)).toBe(true)
    expect(credits.acquire([1])).toBe(false)
    credits.release([], true)
    expect(credits.acquire([1])).toBe(true)
    expect(credits.acquire([0], true)).toBe(false)
    credits.reconcile(plan, [1], 1)
    expect(credits.acquire([1], true)).toBe(false)
    expect(credits.acquire([2])).toBe(true)
  } finally { credits.clear() }
})

it('delivers stats while a command is pending and leaves its reply pending', async () => {
  class FakeChild extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) })
    stdout = new PassThrough()
    stderr = new PassThrough()
    killed = false

    kill() {
      this.killed = true
      this.emit('close', 0)
      return true
    }
  }

  configureResources(resourceAllocation())
  hydratePerformanceSettings({ preview_gpu_sessions: 1 })
  const child = new FakeChild()
  fakeWorker.child = child
  const stats = vi.fn()
  const host = residentWorker('unused', 'unused', new DecodePathMemory(), vi.fn(), stats)
  const { packet, root } = fixture()
  const stage = host.stage(packet, async () => ({ release() {} }))
  child.stdout.write(`${JSON.stringify({
    type: 'plan', width: root.width, height: root.height,
    inputs: [[root.width, root.height]], retained: [0],
  })}\n`)
  await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledTimes(2))

  const counters = { published: 3, replaced: 0, cancelled: 1, skipped: 2, late: 1, recoveryUs: 12_000 }
  child.stdout.write(`${JSON.stringify({ type: 'stats', ...counters })}\n`)
  expect(stats).toHaveBeenCalledWith(counters)
  let settled = false
  void stage.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  expect(settled).toBe(false)

  child.stdout.write('{"type":"ready"}\n')
  await expect(stage).resolves.toEqual({ type: 'ready' })
  host.close()
  await host.closed
})

it('returns and logs a stage refusal reason', async () => {
  class FakeChild extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) })
    stdout = new PassThrough()
    stderr = new PassThrough()
    killed = false
    kill() { this.killed = true; this.emit('close', 0); return true }
  }
  configureResources(resourceAllocation())
  const child = new FakeChild()
  fakeWorker.child = child
  const stats = vi.fn()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const host = residentWorker('unused', 'unused', new DecodePathMemory(), vi.fn(), stats)
  const { packet } = fixture()
  ;(packet.project.media_pool as Record<string, { decode_path?: unknown }>).bars!.decode_path = { lane: 'sw' }
  const stage = host.stage(packet, async () => ({ release() {} }))
  child.stdout.write('{"type":"unsupported","reason":"factory cannot carry sw"}\n')
  await expect(stage).resolves.toEqual({ type: 'unsupported', reason: 'factory cannot carry sw' })
  expect(warn).toHaveBeenCalledOnce()
  expect(warn).toHaveBeenCalledWith('[native-video] unsupported stage:', 'factory cannot carry sw')
  expect(stats).not.toHaveBeenCalled()
  host.close()
  await host.closed
})

/** A machine whose hardware answer is NVDEC: software here can only come from
 * the remembered failure. */
function namedAfterFailure(memory: DecodePathMemory, path: string, version: string) {
  return memory.resolve(path, version, { codec: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }, 'planes',
    async () => ({ lane: 'nvdec', device: null, ok: true, reason: null }), new AbortController().signal)
}

it('ends a stage with the source failure the worker reported before it exited', async () => {
  class FakeChild extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) })
    stdout = new PassThrough()
    stderr = new PassThrough()
    killed = false
    kill() { this.killed = true; this.emit('close', 0); return true }
  }
  configureResources(resourceAllocation())
  const child = new FakeChild()
  fakeWorker.child = child
  const memory = new DecodePathMemory()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const host = residentWorker('unused', 'unused', memory, vi.fn())
  const { packet } = fixture()
  const stage = host.stage(packet, async () => ({ release() {} }))
  const version = 'v1'
  child.stdout.write('{"type":"plan","width":320,"height":240,"inputs":[[320,240]],"retained":[]}\n')
  await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledTimes(2))
  child.stdout.write(`${JSON.stringify({ type: 'failed', path: 'bars', version,
    decodePath: { lane: 'nvdec' }, message: 'decode failed' })}\n`)
  await vi.waitFor(() => expect(warn).toHaveBeenCalled())
  child.emit('close', 1)
  await expect(stage).resolves.toEqual({ type: 'failed', message: 'decode failed' })
  await expect(host.closed).resolves.toEqual({ failure: expect.objectContaining({ message: 'decode failed' }) })
  expect(warn).toHaveBeenCalledWith('[native-video] source failed:', {
    source: 'bars', version, decodePath: { lane: 'nvdec' }, message: 'decode failed',
  })
  expect(warn).not.toHaveBeenCalledWith('[native-video] Viewer exited unexpectedly', 1)
  await expect(namedAfterFailure(memory, 'bars', version)).resolves.toEqual({ lane: 'sw' })
})

it('remembers a source failure reported outside a stage and does not call the exit unexplained', async () => {
  configureResources(resourceAllocation())
  const child = new (class extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) })
    stdout = new PassThrough()
    stderr = new PassThrough()
    killed = false
    kill() { this.killed = true; this.emit('close', 0); return true }
  })()
  fakeWorker.child = child
  const memory = new DecodePathMemory()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const host = residentWorker('unused', 'unused', memory, vi.fn())
  child.stdout.write('{"type":"failed","path":"bars","version":"v1","decodePath":{"lane":"nvdec"},"message":"decode failed"}\n')
  await vi.waitFor(() => expect(warn).toHaveBeenCalled())
  child.emit('close', 1)
  await expect(host.closed).resolves.toEqual({ failure: expect.objectContaining({ message: 'decode failed' }) })
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn).not.toHaveBeenCalledWith('[native-video] Viewer exited unexpectedly', 1)
  await expect(namedAfterFailure(memory, 'bars', 'v1')).resolves.toEqual({ lane: 'sw' })
})

it('grants every shared output handle, forwards a picture slot and keeps every deferred release', async () => {
  configureResources(resourceAllocation())
  const child = new (class extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), { write: vi.fn((_chunk: string) => true) })
    stdout = new PassThrough()
    stderr = new PassThrough()
    killed = false
    kill() { this.killed = true; this.emit('close', 0); return true }
  })()
  fakeWorker.child = child
  const receive = vi.fn()
  const host = residentWorker('unused', 'unused', new DecodePathMemory(), receive)
  const { packet, root } = fixture()
  const handles = Array.from({ length: NATIVE_VIEWER_OUTPUTS }, (_, index) => {
    const handle = Buffer.alloc(8)
    handle.writeBigUInt64LE(BigInt(index + 1))
    return handle
  })
  const stage = host.stage(packet, async () => ({
    handles,
    release() {},
  }))
  child.stdout.write(`${JSON.stringify({
    type: 'plan', width: root.width, height: root.height,
    inputs: [], retained: [],
  })}\n`)
  await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledTimes(2))
  const grant = JSON.parse(child.stdin.write.mock.calls[1]![0].trim())
  expect(grant.viewer.handles).toEqual(handles.map((_, index) => String(index + 1)))
  child.stdout.write('{"type":"ready"}\n')
  await expect(stage).resolves.toEqual({ type: 'ready' })

  const picture = { type: 'picture', ticket: 7, epoch: 1, positionUs: 0, slot: NATIVE_VIEWER_OUTPUTS - 1 }
  child.stdout.write(`${JSON.stringify(picture)}\n`)
  expect(receive).toHaveBeenCalledWith(expect.any(String), picture)

  // Every release that arrives during a graph change is sent after it.
  const sent = () => child.stdin.write.mock.calls.map(([line]) => JSON.parse(line.trim()))
  const again = host.stage(packet, async () => { throw Error('the output is kept') })
  await vi.waitFor(() => expect(sent().filter(command => command.cmd === 'stage')).toHaveLength(2))
  host.release(7)
  host.release(8)
  expect(sent().some(command => command.cmd === 'release')).toBe(false)
  child.stdout.write(`${JSON.stringify({
    type: 'plan', width: root.width, height: root.height,
    inputs: [], retained: [],
  })}\n`)
  await vi.waitFor(() => expect(sent().filter(command => command.cmd === 'grant')).toHaveLength(2))
  child.stdout.write('{"type":"ready"}\n')
  await expect(again).resolves.toEqual({ type: 'ready' })
  expect(sent().filter(command => command.cmd === 'release').map(command => command.ticket)).toEqual([7, 8])
  host.close()
  await host.closed
})

const desktop = join(import.meta.dirname, '../../..')
function fixture() {
  const project = JSON.parse(readFileSync(join(desktop, 'native/video/tests/snapshot.json'), 'utf8'))
  const root = project.compositions.timeline
  const cut = structuredClone(root.tracks[0].layers[0])
  cut.id = 'next'
  cut.t_start_us = 500_000
  cut.t_end_us = 1_000_000
  cut.params.media = 'next'
  project.media_pool.next = structuredClone(project.media_pool.bars)
  root.tracks[0].layers.push(cut)
  const paths = { bars: join(desktop, 'fixtures/media/tiny.mp4'), next: join(desktop, 'fixtures/media/tiny.mkv') }
  return { packet: { project, paths } as VideoSnapshot, root }
}

const copy = process.platform !== 'win32' || process.env.WEFTCUT_NATIVE_VIDEO === 'copy'
const realWorker = ['1', 'copy', 'viewer'].includes(process.env.WEFTCUT_NATIVE_VIDEO ?? '')
type NamedMedia = Record<string, { version?: string; decode_path?: { lane: string } }>
/** The path this run's worker carries: its transport refuses any other. */
function carried(packet: VideoSnapshot) {
  const media = packet.project.media_pool as NamedMedia
  for (const item of Object.values(media)) {
    item.version = 'v1'
    item.decode_path = { lane: copy ? 'sw' : 'd3d11va' }
  }
  return media
}

function outputs(gpu: ReturnType<typeof loadMotifNative>['gpu'] | undefined) {
  return async (_tag: string, { width, height }: Plan) => {
    if (!gpu) return { release() {} }
    const pools = Array.from({ length: NATIVE_VIEWER_OUTPUTS }, () => gpu.openPool({ use: 'copy', width, height, format: 'rgba' }))
    return { handles: pools.map(pool => pool.handle()), release: () => pools.forEach(pool => pool.close()) }
  }
}

it.runIf(realWorker)('a file the real worker cannot open ends the stage with that file and its named path', async () => {
  configureResources(resourceAllocation())
  hydratePerformanceSettings({ preview_gpu_sessions: 1 })
  const { packet } = fixture()
  const media = carried(packet)
  const notVideo = join(desktop, 'native/video/tests/snapshot.json')
  packet.paths.bars = notVideo
  const gpu = copy ? undefined : loadMotifNative({ scratchIdleBytes: 0, bandThreads: 1 }).gpu!
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const memory = new DecodePathMemory()
  const { binary, dlls } = videoPaths(desktop)
  const host = residentWorker(binary, dlls, memory, vi.fn())
  try {
    const staged = await host.stage(packet, outputs(gpu))
    expect(staged.type).toBe('failed')
    const { failure } = await host.closed
    expect(failure).toMatchObject({ path: notVideo, version: 'v1', decodePath: media.bars!.decode_path })
    expect(warn).not.toHaveBeenCalledWith('[native-video] Viewer exited unexpectedly', expect.anything())
  } finally { host.close(); await host.closed }
})

it.runIf(realWorker)(
  'survives edits with a borrowed picture, advances across a cut from one audio observation and parks', async () => {
    configureResources(resourceAllocation())
    hydratePerformanceSettings({ preview_gpu_sessions: 1 })
    const { packet, root } = fixture()
    carried(packet)
    const gpu = copy ? undefined : loadMotifNative({ scratchIdleBytes: 0, bandThreads: 1 }).gpu!
    const reserve = vi.spyOn(previewGpuBudget, 'reserve')
    const allocate = vi.fn(outputs(gpu))
    const pictures: ViewerPicture[] = []
    const { binary, dlls } = videoPaths(desktop)
    const host = residentWorker(binary, dlls, new DecodePathMemory(), (_, frame) => {
      pictures.push(frame)
      if (frame.epoch !== 1) host.release(frame.ticket)
    })
    const sample = (epoch: number, audibleUs: number, playing = false) =>
      host.sample({ epoch, audibleUs, playing, leadUs: 0 })
    const received = (epoch: number, earliest: number) => vi.waitFor(() =>
      expect(pictures.some(p => p.epoch === epoch && p.positionUs >= earliest)).toBe(true))
    try {
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      sample(1, 0)
      await received(1, 0)
      root.tracks[0].layers[0].params.opacity.value = 0.5
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      expect(allocate).toHaveBeenCalledOnce()
      expect(reserve).toHaveBeenCalledOnce()
      sample(2, 33_333)
      host.release(pictures[0]!.ticket)
      await received(2, 33_333)
      const edited = pictures.find(p => p.epoch === 2)!
      if (copy) {
        expect(edited.rgba?.pixels.byteLength).toBe(root.width * root.height * 4)
        expect(edited.rgba?.pixels[3]).toBe(128)
      } else expect(edited.rgba).toBeUndefined()
      sample(3, 333_333, true)
      await received(3, 500_000)
      expect(previewGpuBudget.snapshot().sessions.used).toBe(1)
      hydratePerformanceSettings({ preview_gpu_sessions: 2 })
      sample(4, 0)
      await received(4, 0)
      reserve.mockClear()
      sample(5, 333_333, true)
      await received(5, 500_000)
      if (resourceAllocation().task_threads > 1) {
        expect(reserve.mock.results.some(r => r.value?.bufferLease)).toBe(true)
        await vi.waitFor(() => expect(previewGpuBudget.snapshot().sessions.used).toBe(1))
      }
      root.width *= 2
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      expect(allocate.mock.lastCall![1].width).toBe(root.width)
      sample(6, 0)
      await received(6, 0)
      if (copy) expect(pictures.find(p => p.epoch === 6)?.rgba?.pixels.byteLength).toBe(root.width * root.height * 4)
      const videos = root.tracks[0].layers
      root.tracks[0].layers = [{ ...videos[0], params: {
        kind: 'Color', width: root.width, height: root.height,
        color: { mode: 'Static', value: { r: 11, g: 22, b: 33, a: 255 } },
      } }]
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      sample(7, 0)
      await received(7, 0)
      expect(previewGpuBudget.snapshot().sessions.used).toBe(0)
      if (copy) expect(Array.from(pictures.find(p => p.epoch === 7)!.rgba!.pixels.slice(0, 4))).toEqual([11, 22, 33, 255])
      root.tracks[0].layers = videos
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      sample(9, 0)
      await received(9, 0)
      expect(previewGpuBudget.snapshot().sessions.used).toBe(1)
      await host.park()
      expect(previewGpuBudget.snapshot().sessions.used).toBe(0)
      expect(gpuBufferBudget.snapshot().used_bytes).toBe(0)
      expect(await host.stage(packet, allocate)).toEqual({ type: 'ready' })
      sample(1, 100_000)
      await received(1, 100_000)
    } finally { host.close(); await host.closed }
  }, 30_000)

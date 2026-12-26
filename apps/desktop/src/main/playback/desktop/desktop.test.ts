import { getEventListeners } from 'node:events'
import { dirname } from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { MotifError } from '../../../shared/motifs/errors'
import { MOTIF_DEADLINES } from '../../../shared/motifs/tuning'
import { hashCacheKey } from '../../../shared/motifs/cacheKey'
import { motifFrameStem } from '../../motif/frameAddress'
import { motifLayerParams } from '../../state/mutations/motif'
import { bakeStore } from './testing/motif'
import { HOLD_EXTRAPOLATION, inIdentity, outIdentity } from '../../../shared/keyframe'
import { MIB } from '../../../shared/performance-settings'
import { previewDecoderMiB } from '../../previewGpuBudget'
import { textParamsDefault } from '../../state/mutations/add'
import { createPictures, maxPictureSide } from './text'
import { projectPicture } from '../document/project'
import { rootComposition, type TextParams } from '../../state/model'
import * as attachment from '../document'
import type { DocumentEvent } from '../document'
import { Script, stagedVideos, timeline } from '../document/testing/fixture'
import { accepted, setup } from '../governor/testing/budgets'
import { WireError } from '../wire'
import { maxSupplyBytes, version } from '../wire/codec'
import type { Host } from '../worker'
import { ScriptedWorker } from '../worker/testing/launch'
import { capacity, ended, inspection as published, picture, plan, ready, refused, sample } from '../worker/testing/scripted'
import { createPlayback, type Desktop } from '.'
import { installation, inspection, viewer } from './policy'
import { proxyFiles } from './files'
import type { Control, MotifDecision, MotifInput, Open, PictureCommand } from '../../../shared/nativeViewer'
import { device } from './testing/device'

beforeEach(() => { vi.useFakeTimers() })
const flush = () => vi.advanceTimersByTimeAsync(0)
const advance = () => vi.advanceTimersByTimeAsync(inspection.cadenceMs)

function fixture(overrides: Partial<Desktop> = {}) {
  const { p } = timeline()
  const project = new Script(p)
  const { options, preview, buffers, limits, settings, background, listeners } = setup()
  const launches: Host[] = []
  const workers: ScriptedWorker[] = []
  const events: DocumentEvent[] = []
  const control = vi.fn<(message: Control) => void>()
  let opening: Open
  function tick(position = 0, delta = 0n) {
    const { view, revision, firstEpoch, root } = opening
    app.observe({ view, revision, firstEpoch, root, epoch: String(BigInt(firstEpoch) + delta),
      sequence: '1', pageObservedUs: '11', kind: 'position', playing: false, audibleUs: String(position) })
  }
  const log = { line: vi.fn<(s: string) => void>(), diagnostic: vi.fn(), failure: vi.fn() }
  const process = { binary: 'worker', env: {}, guard: vi.fn(), release: vi.fn() }
  const app = createPlayback({
    delivery: 'bytes', process, exists: () => true, project: () => project, log,
    control(message) {
      control(message)
      if (message.kind === 'open') {
        opening = message
        tick()
      }
    },
    files: { statAsync: async () => null, probeMedia: async () => { throw Error('unexpected proxy') } },
    resolve: async () => ({ ok: false, lane: null, device: null, reason: 'software' }),
    budgets: options, documentEvent: e => events.push(e),
    start(host) {
      launches.push(host)
      const worker = new ScriptedWorker(host.launch, host.event)
      workers.push(worker)
      return worker
    },
    ...overrides,
  })
  function denyPlan() {
    const worker = workers.at(-1)!
    const scope = worker.scope()
    const release = options.resources.reserve(0, 1)
    const previous = limits.memory
    limits.memory = options.resources.snapshot().reserved_mib
    const denied = launches.at(-1)!.governor.plan({ ...plan, scope }, new Map())
    limits.memory = previous
    if (!('reason' in denied)) throw Error('expected a denial')
    worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { admissionDenied: denied.reason } }, planDenial: denied })
    release()
    return { view: String(scope.view), revision: String(scope.revision) }
  }
  return { app, project, launches, workers, events, tick, control, epoch: () => BigInt(opening.firstEpoch), log, process,
    preview, buffers, limits, settings, background, listeners, resources: options.resources, denyPlan }
}

test('launch prepends bundled libraries without losing or mutating the inherited environment', () => {
  for (const [os, key, suffix, folder, separator] of [
    ['linux', 'LD_LIBRARY_PATH', '', 'linux/lib', ':'],
    ['darwin', 'DYLD_FALLBACK_LIBRARY_PATH', '', 'mac/lib', ':'],
    ['win32', 'Path', '.exe', 'win/bin', ';'],
  ] as const) {
    const base = os === 'win32' ? 'C:/app' : '/app'
    const inherited = { [key]: 'other', KEEP: 'yes' }
    const installed = installation(base, os, inherited)
    expect(installed.binary.replaceAll('\\', '/')).toBe(base + '/native/target/release/weftcut-video-host' + suffix)
    expect(installed.env[key]?.replaceAll('\\', '/')).toBe(base + '/resources/ffmpeg-lgpl/' + folder + separator + 'other')
    expect(installed.env.KEEP).toBe('yes')
    expect(inherited[key]).toBe('other')
  }
})

test('only the loaded editor with an admitted project owns a view and a serving clock', async () => {
  let admitted = false
  const f = fixture({ project: () => admitted ? f.project : null })
  const { app, project, control, workers, launches } = f
  app.editorLoaded()
  await flush()
  expect(project.listeners.size).toBe(0)
  admitted = true
  app.workspaceOpened()
  await flush()
  const first = workers[0]
  expect(launches[0]).toMatchObject({ ...f.process, launch: { mode: 'inspection' } })
  expect(first.observe).not.toHaveBeenCalled()
  first.serve()
  await flush()
  expect(first.observe).toHaveBeenCalledWith({ ...sample, pageObservedUs: 11n, mainSendUs: expect.any(BigInt) })
  project.edit(p => { rootComposition(p).width++ })
  await flush()
  expect(control.mock.calls.filter(([m]) => m.kind === 'open')).toHaveLength(1)
  first.serve()
  await flush()
  expect(first.observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: sample.epoch + 1n }))
  app.filesChanged()
  await flush()
  expect(first.shutdown).toHaveBeenCalled()
  expect(workers[1].last.revision).toBeGreaterThan(first.last.revision)
  workers[1].serve()
  await flush()
  app.editorGone()
  expect(project.listeners.size).toBe(0)
  expect(workers[1].shutdown).toHaveBeenCalled()
  app.workspaceOpened()
  await flush()
  expect(workers).toHaveLength(2)
  expect(workers[1].observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: sample.epoch + 2n }))
  app.editorLoaded()
  await flush()
  expect(workers[2].last.view).not.toBe(first.last.view)
  expect(new Set(launches.map(h => h.launch.worker)).size).toBe(launches.length)
  app.workspaceChanging()
  expect(workers[2].shutdown).toHaveBeenCalled()
  expect(project.listeners.size).toBe(0)
})

test('losing the serving editor retires the worker and subscriptions without waking the departing page', async () => {
  const { app, workers, project, control, preview, buffers } = fixture({
    viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() },
  })
  const releasePreview = vi.fn()
  const releaseBuffers = vi.fn()
  vi.spyOn(preview, 'onRelease').mockReturnValue(releasePreview)
  vi.spyOn(buffers, 'onRelease').mockReturnValue(releaseBuffers)
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  worker.serve()
  await flush()
  expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'open' }))
  expect(project.listeners.size).toBeGreaterThan(0)
  control.mockClear()
  app.editorGone()
  await flush()
  expect(control).not.toHaveBeenCalled()
  expect(worker.shutdown).toHaveBeenCalled()
  expect(project.listeners.size).toBe(0)
  expect(releasePreview).toHaveBeenCalledOnce()
  expect(releaseBuffers).toHaveBeenCalledOnce()
})

test('duplicate open and load notifications keep the serving view', async () => {
  const { app, workers, events } = fixture()
  app.editorLoaded()
  await flush()
  workers[0].serve()
  const serving = events.at(-1)
  app.workspaceOpened()
  app.editorLoaded()
  await flush()
  expect(events.at(-1)).toBe(serving)
  expect(workers[0].shutdown).not.toHaveBeenCalled()
})

test('a project replacement without a workspace notification stops its clock and permits a fresh view', async () => {
  const { app, workers, project, control } = fixture()
  app.editorLoaded()
  await flush()
  workers[0].serve()
  await flush()
  project.edit(() => {}, true)
  await flush()
  expect(control.mock.calls.filter(([m]) => m.kind === 'open')).toHaveLength(1)
  expect(workers[0].shutdown).toHaveBeenCalled()
  app.workspaceOpened()
  await flush()
  expect(workers.at(-1)?.last.view).not.toBe(workers[0].last.view)
})

test('detach cancels both queued and future release notifications to the attachment', async () => {
  const create = vi.spyOn(attachment, 'createDocument')
  const { app, buffers } = fixture()
  const capacityChanged = vi.spyOn(create.mock.results[0].value, 'capacityChanged')
  app.editorLoaded()
  await flush()
  const release = () => buffers.release(buffers.reserve('motif', 1))
  release()
  await flush()
  expect(capacityChanged).toHaveBeenCalledOnce()
  capacityChanged.mockClear()
  release()
  app.workspaceChanging()
  await flush()
  release()
  await flush()
  expect(capacityChanged).not.toHaveBeenCalled()
})

test('inspection immediately returns a forwarded picture because it has no reader', async () => {
  const { app, workers, events } = fixture()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  worker.serve()
  const release = vi.fn()
  worker.send({ kind: 'Picture', body: { ...picture, scope: worker.scope() }, release })
  expect(events.at(-1)?.kind).toBe('Picture')
  expect(release).toHaveBeenCalledOnce()
})

test('proxy waits disconnect on abort, skip queued work and keep native stat and probe units', async () => {
  const { p, first } = timeline()
  const file = p.media_pool[first]
  const stat = { size: file.file_size, mtimeSecs: file.file_mtime }
  const blocked = new AbortController()
  const probeMedia = vi.fn((path: string) => path === 'fresh' ? Promise.resolve(JSON.stringify(file)) : new Promise<string>(() => {}))
  const files = proxyFiles({ statAsync: async () => stat, probeMedia })
  const work = Array.from({ length: inspection.proxyConcurrency + 1 }, () => files.probe('old', blocked.signal))
  blocked.abort()
  const settled = Promise.allSettled(work)
  const signal = new AbortController().signal
  expect(await files.probe('fresh', signal)).toMatchObject({ file_size: stat.size, file_mtime: stat.mtimeSecs, metadata: file.metadata })
  expect(await files.stat('fresh', signal)).toEqual(stat)
  expect(probeMedia.mock.calls.filter(([p]) => p === 'old')).toHaveLength(inspection.proxyConcurrency)
  expect(await settled).toEqual(work.map(() => ({ status: 'rejected', reason: blocked.signal.reason })))
})

test('a completed proxy starts the next wait, while an aborted completion does no more work', async () => {
  const stage = new AbortController()
  const replies: ((json: string) => void)[] = []
  const files = proxyFiles({
    statAsync: vi.fn(),
    probeMedia: () => new Promise(resolve => replies.push(resolve)),
  })
  const work = Array.from({ length: inspection.proxyConcurrency + 2 }, () => files.probe('proxy', stage.signal))
  const settled = Promise.allSettled(work)
  expect(replies).toHaveLength(inspection.proxyConcurrency)
  replies.shift()!('{}')
  await flush()
  expect(replies).toHaveLength(inspection.proxyConcurrency)
  stage.abort()
  const stale = '{"metadata":"obsolete"}'
  const parse = vi.spyOn(JSON, 'parse')
  for (const reply of replies.splice(0)) reply(stale)
  await flush()
  expect(parse).not.toHaveBeenCalledWith(stale)
  expect(replies).toEqual([])
  expect(await settled).toEqual([{ status: 'fulfilled', value: {} },
    ...work.slice(1).map(() => ({ status: 'rejected', reason: stage.signal.reason }))])
})

test('a plan denial records the governor numbers and retries on a real release', async () => {
  const { app, workers, launches, events, limits, buffers, log } = fixture()
  const held = buffers.reserve('motif', 100)!
  limits.bytes = held.bytes
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  const deny = launches[0].governor.plan({ ...plan, scope }, new Map())
  if (!('reason' in deny)) throw Error('expected a denial')
  worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { admissionDenied: deny.reason } }, planDenial: deny })
  expect(events.at(-1)).toMatchObject({ kind: 'denied', planDenial: deny })
  expect(log.failure).toHaveBeenCalledWith(expect.stringContaining(deny.detail))
  buffers.release(held)
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision: scope.revision })
})

test.each(['before', 'during', 'after', 'later'])('only the Pixi return (%s cleanup) wakes a decoder denial', async timing => {
  const { app, launches, workers, limits, buffers, log, preview, events } = fixture()
  const held = preview.reserve('pixi', { width: 32, height: 32 })!
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  const governor = launches[0].governor
  const grant = accepted(governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  const slot = { ...capacity.slots[0], width: 32, height: 32, codedPixels: 1024n, inputBytes: 8192n }
  const [decoder] = accepted(governor.capacity({ ...capacity, scope, slots: [slot] }))
  limits.bytes = buffers.snapshot().used_bytes
  const denial = governor.capacity({ ...capacity, scope })
  if (Array.isArray(denial)) throw Error('expected a denial')
  expect(log.failure).toHaveBeenCalledWith(expect.stringContaining(denial.detail))
  if (timing === 'before') {
    preview.release(held)
    await flush()
  }
  decoder.release()
  grant.fixed.release()
  if (timing === 'during') preview.release(held)
  grant.outputs.lease.release()
  if (timing === 'after') preview.release(held)
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: denial.reason } } })
  await flush()
  if (timing === 'later') {
    expect(events.at(-1)?.kind).toBe('denied')
    preview.release(held)
    await flush()
  }
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision: scope.revision })
})

test('a plan waits for a net release, rearms on another denial and serves without an edit', async () => {
  const { app, workers, launches, limits, background, listeners, events } = fixture()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const { governor } = launches[0]
  const revision = worker.last.revision
  const cost = [plan.sceneBytes + plan.targetBytes, plan.readbackBytes, plan.outputBytes]
    .reduce((sum, bytes) => sum + Math.ceil(Number(bytes) / MIB), 0)
  limits.memory = cost
  for (const jobs of [2, 1]) {
    background(jobs)
    const scope = worker.scope()
    const answer = governor.plan({ ...plan, scope }, new Map())
    if (!('reason' in answer)) throw Error('expected a denial')
    expect(answer.reason).toBe('resource')
    expect(listeners.size).toBe(0)
    worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { admissionDenied: answer.reason } }, planDenial: answer })
    await flush()
    expect(listeners.size).toBe(1)
    expect(events.at(-1)?.kind).toBe('denied')
    background(jobs - 1)
    await flush()
    expect(listeners.size).toBe(0)
    expect(events.at(-1)).toMatchObject({ kind: 'staged', revision })
  }
  const grant = accepted(governor.plan({ ...plan, scope: worker.scope() }, new Map()))
  worker.serve()
  expect(events.at(-1)).toMatchObject({ kind: 'serving', revision })
  app.quit()
  grant.fixed.release()
  grant.outputs.lease.release()
})

test.each(['park', 'edit', 'detach', 'reset'] as const)('a %s cancels a resource wait and its queued wake', async path => {
  const { app, workers, launches, limits, background, listeners, project } = fixture({
    viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() },
  })
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  background(1)
  limits.memory = 1
  const denial = launches[0].governor.plan({ ...plan, scope }, new Map())
  if (!('reason' in denial)) throw Error('expected a denial')
  worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { admissionDenied: denial.reason } }, planDenial: denial })
  expect(listeners.size).toBe(1)
  if (path === 'edit') project.edit(p => { rootComposition(p).width++ })
  background(0)
  if (path === 'park') app.availability('hidden')
  if (path === 'detach') app.editorGone()
  if (path === 'reset') app.filesChanged()
  await flush()
  expect(listeners.size).toBe(0)
  expect(worker.stages.filter(stage => stage.revision === scope.revision)).toHaveLength(1)
  app.quit()
})

test('a refused decoder never arms the ledger or retries on a foreign release', async () => {
  const { app, workers, launches, listeners, buffers, resources } = fixture()
  const subscribe = vi.spyOn(resources, 'onRelease')
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const { governor } = launches[0]
  const scope = worker.scope()
  const grant = accepted(governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  expect(governor.capacity({ ...capacity, scope, spare: true })).toMatchObject({ reason: 'refused' })
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'refused' } } })
  buffers.release(buffers.reserve('motif', 1))
  await flush()
  expect(subscribe).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
  expect(worker.stages).toHaveLength(1)
  app.quit()
})

test('after a failed yield, jobs draining behind the reopened Pixi decoder bring the same revision to a picture', async () => {
  const send = vi.fn()
  const skipped = vi.fn()
  const { app, workers, launches, limits, resources, background, control, listeners, epoch } = fixture({
    viewer: { gpu: null, luid: null, send, texture: vi.fn() }, offerSkipped: skipped,
  })
  const slot = { ...capacity.slots[0], inputBytes: capacity.slots[0].codedPixels * 4n }
  const decoder = Math.ceil(previewDecoderMiB(Number(slot.codedPixels), 'copy'))
  const jobs = Math.floor(decoder / 2)
  background(jobs)
  let pixi = resources.reserve(0, decoder)
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const { governor } = launches[0]
  const original = worker.scope()
  const scope = { view: String(original.view), revision: String(original.revision) }
  const attempt = () => {
    const current = worker.scope()
    expect(current).toMatchObject({ view: original.view, revision: original.revision })
    const grant = accepted(governor.plan({ ...plan, scope: current }, new Map()))
    worker.serve()
    return grant
  }
  const deny = (grant: ReturnType<typeof attempt>) => {
    const scope = worker.scope()
    const answer = governor.capacity({ ...capacity, scope, slots: [slot] })
    expect(answer).toMatchObject({ reason: 'resource' })
    expect(Object.keys(answer).sort()).toEqual(['detail', 'reason'])
    grant.fixed.release()
    grant.outputs.lease.release()
    worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'resource' } } })
  }
  const yieldPage = async () => {
    expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ makeRoom: expect.objectContaining(scope) }))
    pixi()
    app.yielded(scope)
    await flush()
    expect(listeners.size).toBe(0)
  }

  const first = attempt()
  const buffer = Math.ceil(Number(slot.inputBytes) / MIB)
  limits.memory = resources.snapshot().reserved_mib + buffer
  deny(first)
  await yieldPage()
  background(jobs + 1)
  deny(attempt())
  expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'denied' })
  expect(skipped).toHaveBeenCalledWith(scope, 'resource',
    { asked: decoder, held: limits.memory - decoder + 1, limit: limits.memory }, 0, true)
  pixi = resources.reserve(0, decoder)
  await flush()
  const denied = worker.scope()
  background(0)
  await flush()
  expect(worker.scope().session).toBeGreaterThan(denied.session)
  expect(listeners.size).toBe(0)
  deny(attempt())
  await yieldPage()
  const grant = attempt()
  const loans = accepted(governor.capacity({ ...capacity, scope: worker.scope(), slots: [slot] }))
  if (grant.outputs.kind !== 'bytes') throw Error('missing storage')
  worker.send({ kind: 'Picture', body: { ...picture, scope: worker.scope(), publication: { ...picture.publication, epoch: epoch() } },
    bytes: grant.outputs.views[0], release: vi.fn() })
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'picture', picture: expect.objectContaining(scope) }))
  app.quit()
  for (const loan of loans) loan.release()
  grant.fixed.release()
  grant.outputs.lease.release()
})

test.each([
  ['shared-d3d11', 'sessions'], ['shared-d3d11', 'area'], ['shared-d3d11', 'bytes'],
  ['bytes', 'bytes'], ['bytes', 'resource'],
] as const)('%s %s offers count only foreign claims and include an exact fit', async (delivery, reason) => {
  for (const fits of [false, true]) {
    const skipped = vi.fn()
    const shared = delivery === 'shared-d3d11'
    const { app, workers, launches, limits, settings, preview, buffers, control, resources, background } = fixture({
      delivery, viewer: { ...device(), send: vi.fn(), texture: vi.fn() }, offerSkipped: skipped,
      resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
    })
    const slot = { ...capacity.slots[0], sourceKind: shared ? 'd3d11' as const : 'planes' as const, width: 8, height: 8, codedPixels: 64n, inputBytes: 256n }
    const decoder = Math.ceil(previewDecoderMiB(Number(slot.codedPixels), 'copy'))
    const pixiMiB = decoder - 1
    const pixi = reason === 'resource' ? null : preview.reserve('pixi', slot, 1)
    const release = pixi ? () => preview.release(pixi) : resources.reserve(0, pixiMiB)
    const motif = reason === 'bytes' ? buffers.reserve('motif', 1) : null
    background(1)
    app.editorLoaded()
    await flush()
    const worker = workers[0]
    const { governor } = launches[0]
    const scope = worker.scope()
    const grant = accepted(governor.plan({ ...plan, scope, delivery, requireHardware: shared }, new Map()))
    worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
    const question = { ...capacity, scope, slots: [slot] }
    const [own] = accepted(governor.capacity(question))
    const [held, asked] = {
      sessions: [preview.snapshot().sessions.used, 1],
      area: [preview.snapshot().codedPixelArea.used, Number(slot.codedPixels)],
      bytes: [buffers.snapshot().used_bytes, Number(slot.inputBytes)],
      resource: [resources.snapshot().reserved_mib + Math.ceil(Number(slot.inputBytes) / MIB), decoder],
    }[reason]
    const editor = reason === 'resource' ? pixiMiB : asked
    const limit = held + asked - editor - Number(!fits)
    if (reason === 'sessions') settings.preview_gpu_sessions = limit
    if (reason === 'area') settings.preview_gpu_pixel_area = limit
    if (reason === 'bytes') limits.bytes = limit
    if (reason === 'resource') limits.memory = limit
    expect(governor.capacity(question)).toMatchObject({ reason })
    worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: reason } } })
    expect(control).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'clear' }))
    own.release()
    await flush()
    if (fits) {
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ makeRoom: expect.any(Object) }))
      expect(skipped).not.toHaveBeenCalled()
    } else {
      expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'denied' })
      expect(skipped).toHaveBeenCalledWith(expect.anything(), reason, { asked, held, limit }, editor, false)
    }
    app.quit()
    grant.fixed.release()
    grant.outputs.lease.release()
    release()
    buffers.release(motif)
  }
})

test.each(['sessions', 'area', 'bytes', 'resource', 'threads', 'refused'] as const)(
  'a %s denial without a matching budget decision cannot offer a yield', async admissionDenied => {
    const shared = admissionDenied === 'sessions' || admissionDenied === 'area'
    const { app, workers, control } = fixture({
      delivery: shared ? 'shared-d3d11' : 'bytes', viewer: { ...device(), send: vi.fn(), texture: vi.fn() },
      resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
    })
    app.editorLoaded()
    await flush()
    const worker = workers[0]
    const scope = worker.scope()
    worker.send({ kind: 'Ready', body: { ...ready, scope, delivery: worker.config.delivery } })
    const identity = { view: String(scope.view), revision: String(scope.revision) }
    worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied } } })
    expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'denied' })
    app.yielded(identity)
    await flush()
    expect(worker.stages).toHaveLength(1)
    app.quit()
  })

test.each(['release', 'report', 'detach'] as const)('a %s before a yield report consumes the denial once', async first => {
  const create = vi.spyOn(attachment, 'createDocument')
  const { app, workers, buffers, denyPlan } = fixture({
    viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() },
  })
  const wake = vi.spyOn(create.mock.results[0].value, 'capacityChanged')
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  const identity = { view: String(scope.view), revision: String(scope.revision) }
  app.yielded(identity)
  denyPlan()
  for (const invalid of [null, {}, { ...identity, view: '0' }, { ...identity, revision: '0' },
    { ...identity, view: scope.view }, { ...identity, extra: true }]) app.yielded(invalid)
  expect(wake).not.toHaveBeenCalled()
  if (first === 'detach') app.editorGone()
  if (first === 'release') buffers.release(buffers.reserve('motif', 1))
  if (first === 'report') app.yielded(identity)
  await flush()
  app.yielded(identity)
  await flush()
  expect(wake).toHaveBeenCalledTimes(first === 'detach' ? 0 : 1)
  expect(worker.stages).toHaveLength(first === 'detach' ? 1 : 2)
  expect(worker.last).toMatchObject({ view: scope.view, revision: scope.revision })
  app.quit()
})

test('the retired launch cannot wake a replacement with its own scene returns', async () => {
  const { app, workers, launches, events, limits } = fixture()
  app.editorLoaded()
  await flush()
  app.filesChanged()
  await flush()
  expect(workers[0].shutdown).toHaveBeenCalled()
  const worker = workers[1]
  const scope = worker.scope()
  const { governor } = launches[1]
  const grant = accepted(governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  limits.bytes = 0
  expect(governor.capacity({ ...capacity, scope })).toMatchObject({ reason: 'bytes' })
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'bytes' } } })
  await flush()
  expect(events.at(-1)?.kind).toBe('denied')
})

test.each(['plan', 'decoder'])('a return during a successful %s grant cannot wake a later denial', async phase => {
  const { app, workers, launches, events, buffers, limits } = fixture()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  const { governor } = launches[0]
  const grant = accepted(governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  const slot = { ...capacity.slots[0], inputBytes: capacity.slots[0].codedPixels * 8n }
  const loans = phase === 'decoder' ? accepted(governor.capacity({ ...capacity, scope, slots: [slot] })) : []
  buffers.release(buffers.reserve('motif', 1))
  await flush()
  limits.bytes = buffers.snapshot().used_bytes
  expect(governor.capacity({ ...capacity, scope })).toMatchObject({ reason: 'bytes' })
  for (const loan of loans) loan.release()
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'bytes' } } })
  await flush()
  expect(events.at(-1)?.kind).toBe('denied')
})

test('a predecessor return can fund a denied replacement plan even before Refused arrives', async () => {
  const { app, launches, workers, project, limits, buffers, events } = fixture()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const governor = launches[0].governor
  const first = worker.scope()
  const grant = accepted(governor.plan({ ...plan, scope: first }, new Map()))
  worker.serve()
  limits.bytes = buffers.snapshot().used_bytes
  project.edit(p => { rootComposition(p).width++ })
  await flush()
  const scope = worker.scope()
  const denial = governor.plan({ ...plan, scope }, new Map())
  if (!('reason' in denial)) throw Error('expected a denial')
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope: first } })
  await flush()
  const reason = { admissionDenied: denial.reason }
  worker.send({ kind: 'Refused', body: { ...refused, scope, reason }, planDenial: denial })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision: scope.revision })
  expect(worker.stages.filter(s => s.revision === scope.revision)).toHaveLength(2)
})

test('a missing executable has one diagnosis across opens and reloads', async () => {
  const binary = '/app/native/worker'
  const { app, log, workers, project } = fixture({
    exists: () => false, process: { binary, env: {}, guard: vi.fn(), release: vi.fn() },
  })
  app.editorLoaded()
  app.editorGone()
  app.editorLoaded()
  app.workspaceOpened()
  await flush()
  expect(log.failure.mock.calls).toEqual([[expect.stringContaining('Missing worker binary ' + binary)]])
  expect(workers).toHaveLength(0)
  expect(project.listeners.size).toBe(0)
})

test('setup and early runtime exits disable new launches and preserve stderr and status', async () => {
  for (const exit of [{ kind: 'setup', code: 2 }, { kind: 'runtime', code: 127 }] as const) {
    const { app, launches, log, project } = fixture()
    app.editorLoaded()
    await flush()
    const host = launches[0]
    const diagnostic = 'loader failure at /app/lib/missing.so'
    host.stderr(diagnostic, false)
    host.event({ kind: 'Failure', reason: { kind: 'boundary' } })
    expect(project.listeners.size).toBe(0)
    host.event({ kind: 'Exit', exit })
    host.event({ kind: 'Settled', archive: { exit, attempts: [], stderr: diagnostic, retained: [] } })
    app.workspaceChanging()
    app.workspaceOpened()
    await flush()
    expect(launches).toHaveLength(1)
    expect(log.line).toHaveBeenCalledWith(expect.stringContaining(diagnostic))
    expect(log.failure).toHaveBeenCalledWith(expect.stringContaining('"code":' + exit.code))
  }
})

test('a failure after negotiation leaves inspection available for the next edit', async () => {
  const { app, launches, project, events } = fixture()
  app.editorLoaded()
  await flush()
  const { launch, event } = launches[0]
  event({ kind: 'HelloAck', body: {
    ...version, features: [], mode: launch.mode, delivery: launch.delivery, limits: launch,
  } })
  event({ kind: 'Failure', reason: { kind: 'boundary' } })
  expect(events.at(-1)?.kind).toBe('failed')
  project.edit(p => { rootComposition(p).width++ })
  await flush()
  expect(events.at(-1)?.kind).toBe('staged')
  expect(launches.at(-1)?.launch.worker).not.toBe(launch.worker)
})

test('the serving line identifies the worker delivery and per-source lanes without exposing paths', async () => {
  const { app, workers, log } = fixture()
  app.editorLoaded()
  await flush()
  app.filesChanged()
  await flush()
  const [retiring, worker] = workers
  const scope = worker.scope()
  const video = {
    ...plan.clips[0], mediaId: 'video', path: '/home/u/private.mov',
    decodePath: { lane: 'vaapi', device: '/dev/dri/renderD9' } as const,
  }
  const clips = [video, { ...plan.clips[1], mediaId: 'overlay' }, { ...video, clipIndex: 2 }]
  log.line.mockClear()
  worker.send({ kind: 'Planned', body: { ...plan, scope, clips } })
  retiring.send({ kind: 'Planned', body: { ...plan, scope: retiring.scope() } })
  retiring.serve()
  expect(log.line).not.toHaveBeenCalled()
  worker.serve()
  expect(log.line).toHaveBeenCalledOnce()
  const report = () => JSON.parse(log.line.mock.calls.at(-1)![0].slice('[native-video] '.length))
  expect(report()).toMatchObject({
    kind: 'serving', revision: String(scope.revision), delivery: 'bytes',
    sources: [
      { mediaId: 'video', clipIndices: [0, 2], decodePath: { lane: 'vaapi', device: 'renderD9' } },
      { mediaId: 'overlay', clipIndices: [1], decodePath: { lane: 'sw' } },
    ],
  })
  const logged = [...log.line.mock.calls, ...log.diagnostic.mock.calls].flat().join('\n')
  for (const path of [video.path, video.decodePath.device, ...plan.clips.map(c => c.path)]) {
    expect(logged).not.toContain(path)
  }

  app.filesChanged()
  await flush()
  const shared = workers[2]
  const delivery = 'shared-d3d11'
  shared.send({ kind: 'Planned', body: { ...plan, scope: shared.scope(), delivery,
    clips: [{ ...video, decodePath: { lane: 'd3d11va' } }] } })
  shared.send({ kind: 'Ready', body: { ...ready, scope: shared.scope(), delivery } })
  expect(report()).toMatchObject({
    kind: 'serving', delivery, sources: [{ mediaId: 'video', decodePath: { lane: 'd3d11va' } }],
  })
})

test('inspection logging samples selections and still summarizes a retired launch', async () => {
  const { app, launches, workers, log } = fixture()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  worker.serve()
  const scope = worker.scope()
  const selections = [{ clipIndex: 3, slot: 0, owner: 1n, requestedSourceUs: 700n, ptsUs: 600n, durationUs: null }]
  const publish = () => worker.send({ kind: 'Inspection', body: { ...published, scope, selections } })
  publish()
  publish()
  expect(log.line.mock.calls.filter(([s]) => s.includes('Inspection'))).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(inspection.summaryMs)
  app.workspaceChanging()
  launches[0].event({ kind: 'Settled', archive: { exit: { kind: 'clean', code: 0 }, retained: [], stderr: '',
    attempts: [{ ...scope, command: 1n, terminal: { kind: 'Ended', body: ended }, complete: true }] } })
  const lines = log.line.mock.calls.map(([message]) => message)
  expect(lines.every(s => s.startsWith('[native-video]'))).toBe(true)
  expect(lines.filter(s => s.includes('Inspection'))).toEqual(Array(2).fill(expect.stringMatching(/clipIndex.*3.*ptsUs.*600/)))
  expect(lines.filter(s => s.includes('Settled'))).toEqual([expect.stringMatching(/clean.*Ended.*parked/)])
})

test('quit detaches synchronously while a worker still owes its exit', async () => {
  const { app, workers, project } = fixture()
  app.editorLoaded()
  await flush()
  workers[0].serve()
  expect(app.quit()).toBeUndefined()
  expect(project.listeners.size).toBe(0)
  expect(workers[0].shutdown).toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('quit permanently closes admission to late workspace and editor notifications', async () => {
  const { app, project, workers } = fixture()
  app.editorLoaded()
  await flush()
  app.quit()
  const subscribe = vi.spyOn(project, 'subscribe')
  app.workspaceOpened()
  app.editorLoaded()
  await flush()
  expect(subscribe).not.toHaveBeenCalled()
  expect(workers).toHaveLength(1)
})

function planesHost() {
  const send = vi.fn<NonNullable<Desktop['viewer']>['send']>()
  const f = fixture({ viewer: { ...device(), send, texture: vi.fn() } })
  async function load() {
    f.app.editorLoaded()
    await flush()
    const host = f.launches.at(-1)!
    const worker = f.workers.at(-1)!
    expect(host.launch.delivery).toBe('bytes')
    const scope = worker.scope()
    const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
    if (grant.outputs.kind !== 'bytes') throw Error('missing storage')
    const { views } = grant.outputs
    worker.serve()
    await flush()
    function publish(output = 0, epoch = f.epoch()) {
      const release = vi.fn()
      const body = { ...picture, scope, publication: { ...picture.publication, epoch, output } }
      worker.send({ kind: 'Picture', body, bytes: views[output], release })
      return release
    }
    function unload() {
      f.app.editorGone()
      grant.fixed.release()
      grant.outputs.lease.release()
    }
    return { worker, publish, unload }
  }
  const pictures = () => send.mock.calls.flatMap(([m]) => m.kind === 'picture' ? [m.picture] : [])
  return { ...f, load, send, pictures }
}

test('each reloaded editor gets all its IPC places despite missing acknowledgements', async () => {
  const { load, pictures } = planesHost()
  for (let i = 0; i <= viewer.sets; ++i) {
    const { publish, worker, unload } = await load()
    const loans = Array.from({ length: viewer.outputCount }, (_, output) => publish(output))
    const delivered = pictures().filter(p => p.view === String(worker.last.view))
    expect(delivered).toHaveLength(loans.length)
    unload()
    for (const release of loans) expect(release).toHaveBeenCalledOnce()
  }
})

test('the viewer stages its lead, samples under backpressure and reserves space for every return', async () => {
  const { load, launches } = planesHost()
  const { worker, unload } = await load()
  expect(worker.last.policy.leadFrames).toBe(viewer.policy.leadFrames)
  const { queue, launch, sampleOnBackpressure } = launches[0]
  expect(sampleOnBackpressure).toBe(true)
  expect(queue).toEqual(viewer.queue)
  expect(queue.records).toBeGreaterThanOrEqual(inspection.queue.records + launch.pictures)
  unload()
})

test('a rejected seek leaves delivery on the last accepted epoch', async () => {
  const { load, tick, pictures } = planesHost()
  const { worker, publish, unload } = await load()
  worker.observe.mockReturnValueOnce(false)
  tick(100, 1n)
  const rejected = sample.epoch + 1n
  expect(worker.observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: rejected }))
  expect(publish(0, rejected)).toHaveBeenCalledOnce()
  const current = publish(1)
  expect(pictures().map(p => p.epoch)).toEqual([String(sample.epoch)])
  expect(current).not.toHaveBeenCalled()
  unload()
  expect(current).toHaveBeenCalledOnce()
})

test('a duplicate load cannot reopen the receiver over a held picture', async () => {
  const { app, load, send } = planesHost()
  const { publish, unload } = await load()
  const release = publish()
  expect(send.mock.calls.map(([m]) => m.kind)).toEqual(['picture'])
  send.mockClear()
  app.editorLoaded()
  expect(send).not.toHaveBeenCalled()
  expect(release).not.toHaveBeenCalled()
  unload()
})

test('GPU loss before the first shared launch leaves the attachment intact', async () => {
  const { app, project, workers } = fixture({
    delivery: 'shared-d3d11', viewer: { ...device(), send: vi.fn(), texture: vi.fn() },
  })
  app.editorLoaded()
  const [subscription] = project.listeners
  expect(subscription).toBeDefined()
  expect(workers).toHaveLength(0)
  app.gpuLost()
  expect([...project.listeners]).toEqual([subscription])
  await flush()
  expect(workers).toHaveLength(1)
  app.quit()
})

test('GPU loss leaves a byte view and its outstanding loan intact', async () => {
  const { app, load, pictures, workers } = planesHost()
  const { worker, publish, unload } = await load()
  const release = publish()
  app.gpuLost()
  await flush()
  expect(worker.shutdown).not.toHaveBeenCalled()
  expect(workers).toHaveLength(1)
  expect(release).not.toHaveBeenCalled()
  app.acknowledge!(pictures()[0].id)
  expect(release).toHaveBeenCalledOnce()
  unload()
})

test.each(['loss', 'send', 'reload', 'replacement', 'quit'])('planes release after their last reader on %s', async path => {
  const send = vi.fn<NonNullable<Desktop['viewer']>['send']>()
  const { app, launches, workers, project, tick } = fixture({
    viewer: { gpu: null, luid: null, send, texture: vi.fn() },
  })
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const scope = worker.scope()
  const grant = accepted(launches[0].governor.plan({ ...plan, scope }, new Map()))
  if (grant.outputs.kind !== 'bytes') throw Error('missing storage')
  const bytes = grant.outputs.views[0]
  worker.serve()
  await flush()
  const publish = (epoch: bigint) => {
    const release = vi.fn()
    worker.send({ kind: 'Picture', body: { ...picture, scope, publication: { ...picture.publication, epoch } }, bytes, release })
    return release
  }
  tick(100, 1n)
  await advance()
  const stale = publish(1n)
  expect(stale).toHaveBeenCalledOnce()
  expect(send.mock.calls.filter(([m]) => m.kind === 'picture')).toEqual([])
  if (path === 'send') send.mockImplementationOnce(() => { throw Error('document gone') })
  const current = publish(2n)
  const msg = send.mock.calls.at(-1)![0]
  if (msg.kind !== 'picture') throw Error('no current delivery')
  if (path !== 'send') expect(current).not.toHaveBeenCalled()
  if (path === 'loss') worker.send({ kind: 'Exit', exit: { kind: 'signal', signal: 'SIGKILL' } })
  if (path === 'reload') app.editorGone()
  if (path === 'replacement') project.edit(() => {}, true)
  if (path === 'quit') app.quit()
  expect(current).toHaveBeenCalledOnce()
  app.acknowledge!(msg.picture.id)
  expect(current).toHaveBeenCalledOnce()
  if (path === 'send') app.editorGone()
  expect(publish(2n)).toHaveBeenCalledOnce()
  expect(send.mock.calls.filter(([m]) => m.kind === 'picture')).toEqual([[msg]])
})

test.each(['refused', 'denied', 'failed', 'end'] as const)(
  'a seek and edit keep the last delivery until the page clears on %s', async outcome => {
    const send = vi.fn<NonNullable<Desktop['viewer']>['send']>()
    const { app, workers, launches, control, tick, project, events, denyPlan } = fixture({
      viewer: { gpu: null, luid: null, send, texture: vi.fn() },
    })
    app.editorLoaded()
    await flush()
    const worker = workers[0]
    const scope = worker.scope()
    const grant = accepted(launches[0].governor.plan({ ...plan, scope }, new Map()))
    if (grant.outputs.kind !== 'bytes') throw Error('missing storage')
    worker.serve()
    await flush()
    const release = vi.fn()
    const body = { ...picture, scope, publication: { ...picture.publication, epoch: sample.epoch } }
    worker.send({ kind: 'Picture', body, bytes: grant.outputs.views[0], release })
    const held = send.mock.calls.at(-1)![0]
    if (held.kind !== 'picture') throw Error('no initial delivery')
    send.mockClear()

    tick(100, 1n)
    await advance()
    expect(worker.observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: sample.epoch + 1n }))
    expect(send).not.toHaveBeenCalled()
    project.edit(p => { rootComposition(p).width++ })
    await flush()
    expect(worker.last.revision).toBeGreaterThan(scope.revision)
    expect(send).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()

    if (outcome === 'end') app.workspaceChanging()
    else {
      if (outcome === 'failed') worker.send({ kind: 'Exit', exit: { kind: 'runtime', code: 1 } })
      else if (outcome === 'denied') denyPlan()
      else worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope() } })
      expect(events.at(-1)?.kind).toBe(outcome)
    }
    const makeRoom = { view: String(worker.last.view), revision: String(worker.last.revision), firstMs: viewer.page.limits.firstMs }
    expect(control).toHaveBeenLastCalledWith(outcome === 'end' ? { kind: 'clear' }
      : { kind: 'clear', reason: outcome, ...(outcome === 'denied' && { makeRoom }) })
    if (outcome === 'refused' || outcome === 'denied') expect(release).not.toHaveBeenCalled()
    app.acknowledge!(held.picture.id)
    expect(release).toHaveBeenCalledOnce()
    app.quit()
    grant.fixed.release()
    grant.outputs.lease.release()
  })

test.each(['shared-d3d11', 'shared-iosurface'] as const)('GPU loss replaces the %s view and its pools without reopening the project', async delivery => {
  const { gpu, pools, luid } = device()
  const texture = vi.fn<NonNullable<Desktop['viewer']>['texture']>(async () => {})
  const { app, workers, project, launches, epoch } = fixture({
    resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
    delivery: delivery === 'shared-d3d11' ? delivery : 'bytes', viewer: { gpu, luid, send: vi.fn(), texture },
    openSurfaces: delivery === 'shared-iosurface' ? () => ({
      name: 'test.' + pools.length, accept: vi.fn(), close: vi.fn(),
      allocate(_, __, count) {
        const handles = Array.from({ length: count }, () => {
          const handle = Buffer.alloc(8, pools.length + 1)
          pools.push({ handle, close: vi.fn() })
          return handle
        })
        return { handles, close: vi.fn(), send: vi.fn() }
      },
    }) : undefined,
  })
  async function serve(index: number) {
    const worker = workers[index]
    const scope = worker.scope()
    expect(launches[index].launch).toMatchObject({ mode: 'viewer', delivery })
    expect(worker.last.requireHardware).toBe(true)
    const grant = accepted(launches[index].governor.plan({ ...plan, scope, delivery, requireHardware: true }, new Map()))
    worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
    await flush()
    const release = vi.fn()
    worker.send({ kind: 'Picture', body: {
      ...picture, scope, delivery, publication: { ...picture.publication, epoch: epoch() },
    }, release })
    expect(texture).toHaveBeenLastCalledWith(expect.objectContaining({ view: String(scope.view) }),
      expect.anything(), expect.any(Function))
    return { grant, release, scope }
  }
  app.editorLoaded()
  await flush()
  const old = await serve(0)
  const previous = pools.map(p => p.handle)
  app.gpuLost()
  expect(workers[0].shutdown).toHaveBeenCalledOnce()
  await flush()
  expect(project.listeners.size).toBe(1)
  expect(workers).toHaveLength(2)
  expect(workers[1].last.view).not.toBe(workers[0].last.view)
  const next = await serve(1)
  expect(previous).not.toContainEqual(texture.mock.calls.at(-1)![1].handle)
  expect(old.release).not.toHaveBeenCalled()
  workers[0].send({ kind: 'Ended', body: { ...ended, scope: old.scope } })
  texture.mock.calls[0][2]()
  expect(old.release).toHaveBeenCalledOnce()
  expect(next.release).not.toHaveBeenCalled()
  texture.mock.calls[1][2]()
  expect(next.release).toHaveBeenCalledOnce()
  app.quit()
  for (const { grant } of [old, next]) {
    grant.fixed.release()
    grant.outputs.lease.release()
  }
})

async function handoverFixture() {
  const offerSkipped = vi.fn()
  const f = fixture({
    offerSkipped,
    viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() },
  })
  f.app.editorLoaded()
  await flush()
  const edit = async () => {
    f.project.edit(p => { rootComposition(p).width++ })
    await flush()
  }
  function endDenied() {
    const worker = f.workers.at(-1)!
    const scope = worker.scope()
    worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'bytes' } } })
    return { view: String(scope.view), revision: String(scope.revision) }
  }
  return { ...f, edit, deny: f.denyPlan, endDenied, offerSkipped,
    clears: () => f.control.mock.calls.flatMap(([m]) => m.kind === 'clear' ? [m] : []) }
}

test.each(['return', 'settle', 'edit', 'navigation', 'replacement', 'detach'] as const)(
  'decoder credits gate the outgoing clear through %s', async path => {
    const { workers, launches, clears, edit, app, resources } = await handoverFixture()
    const worker = workers[0]
    worker.serve()
    const scope = worker.scope()
    const borrow = () => accepted(launches[0].governor.capacity({ ...capacity, scope, slots: [capacity.slots[0]] }))[0]
    const first = borrow()
    const last = borrow()
    await edit()
    worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope(), previousSceneUsable: true } })
    expect(worker.park).toHaveBeenCalledOnce()
    expect(clears()).toEqual([])
    first.release()
    await flush()
    expect(clears()).toEqual([])
    if (path === 'edit') await edit()
    if (path === 'navigation') app.editorGone()
    if (path === 'detach' || path === 'replacement') app.workspaceChanging()
    if (path === 'replacement') app.workspaceOpened()
    expect(clears()).toEqual([])
    if (path === 'settle') {
      worker.send({ kind: 'Settled', archive: { exit: { kind: 'clean', code: 0 }, attempts: [], stderr: '', retained: [] } })
      expect(clears()).toEqual([{ kind: 'clear', reason: 'refused' }])
    }
    last.release()
    await flush()
    expect(resources.snapshot().reserved_mib).toBe(0)
    expect(clears()).toEqual(path === 'return' || path === 'settle' ? [{ kind: 'clear', reason: 'refused' }]
      : path === 'detach' ? [{ kind: 'clear' }] : [])
    app.quit()
  })

test('a plan denial with no decoder credits clears immediately', async () => {
  const { deny, clears, app } = await handoverFixture()
  deny()
  expect(clears()).toEqual([{ kind: 'clear', reason: 'denied', makeRoom: expect.any(Object) }])
  app.quit()
})

test.each(['edit', 'release', 'picture', 'view', 'late buffer'] as const)(
  'a denied yield suppresses further offers across edits until capacity changes (%s)', async evidence => {
    const { workers, app, buffers, preview, clears, edit, deny } = await handoverFixture()
    const session = preview.reserve('pixi', { width: 32, height: 32 })!
    const scope = deny()
    if (evidence === 'late buffer') {
      preview.release(session, true)
      await flush()
    }
    app.yielded(scope)
    if (evidence !== 'late buffer') preview.release(session)
    await flush()
    expect(deny()).toEqual(scope)
    expect(clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
    if (evidence === 'late buffer') buffers.release(session.bufferLease)
    if (evidence === 'release') buffers.release(buffers.reserve('motif', 1))
    await flush()
    await edit()
    if (evidence === 'picture') {
      const worker = workers[0]
      worker.serve()
      worker.send({ kind: 'Picture', body: { ...picture, scope: worker.scope() }, release: vi.fn() })
      await edit()
    }
    if (evidence === 'view') {
      app.workspaceChanging()
      app.workspaceOpened()
      await flush()
    }
    const next = deny()
    expect(next).not.toEqual(scope)
    if (evidence === 'edit' || evidence === 'late buffer') {
      expect(clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
    } else {
      expect(clears().at(-1)?.makeRoom).toMatchObject(next)
    }
    app.quit()
  })

async function blockedView() {
  const f = await handoverFixture()
  const scope = f.deny()
  f.app.yielded(scope)
  await flush()
  expect(f.deny()).toEqual(scope)
  expect(f.clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
  expect(f.offerSkipped).toHaveBeenCalledWith(scope, 'resource', expect.objectContaining({ asked: 1 }), 1, true)
  f.control.mockClear()
  return { ...f, scope }
}

test.each(['output', 'decoder', 'retiring worker'])(
  'returning an earlier engine loan after the next plan keeps yields blocked (%s)', async source => {
    const { app, workers, launches, edit, deny, clears } = await blockedView()
    await edit()
    const first = workers[0].scope()
    const previous = launches[0].governor
    const grant = accepted(previous.plan({ ...plan, scope: first }, new Map()))
    workers[0].serve()
    const decoder = source === 'decoder'
      ? accepted(previous.capacity({ ...capacity, scope: first, slots: [capacity.slots[0]] }))[0] : undefined
    grant.fixed.release()
    if (decoder) grant.outputs.lease.release()
    if (source === 'retiring worker') {
      app.filesChanged()
      await flush()
      expect(workers[0].shutdown).toHaveBeenCalled()
    } else await edit()
    const scope = workers.at(-1)!.scope()
    const next = accepted(launches.at(-1)!.governor.plan({ ...plan, scope }, new Map()))
    if (decoder) decoder.release()
    else grant.outputs.lease.release()
    await flush()
    deny()
    expect(clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
    app.quit()
    next.fixed.release()
    next.outputs.lease.release()
  })

test('rolling back the first decoder when the second is denied keeps yields blocked', async () => {
  const { app, workers, launches, limits, buffers, edit, endDenied, clears } = await blockedView()
  await edit()
  const { governor } = launches[0]
  const scope = workers[0].scope()
  const grant = accepted(governor.plan({ ...plan, scope }, new Map()))
  workers[0].serve()
  const slot = capacity.slots[0]
  limits.bytes = buffers.snapshot().used_bytes + Number(slot.codedPixels * 4n)
  const returned = vi.fn()
  const stop = buffers.onRelease(returned)
  expect(governor.capacity({ ...capacity, scope, slots: [slot, { ...slot, slot: 1 }] })).toMatchObject({ reason: 'bytes' })
  expect(returned).toHaveBeenCalledOnce()
  stop()
  endDenied()
  expect(clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
  app.quit()
  grant.fixed.release()
  grant.outputs.lease.release()
})

test.each(['preview', 'buffer'])('a foreign %s return restores offers through a restaged denial and the next edit', async source => {
  const { scope, app, preview, buffers, workers, edit, deny, clears } = await blockedView()
  const previous = workers[0].scope()
  const session = source === 'preview' ? preview.reserve('pixi', { width: 32, height: 32 }) : null
  if (source === 'preview') preview.release(session, true)
  else buffers.release(buffers.reserve('motif', 1))
  await flush()
  expect(workers[0].scope().session).not.toBe(previous.session)
  expect(deny()).toEqual(scope)
  expect(clears().at(-1)?.makeRoom).toMatchObject(scope)
  await edit()
  const next = deny()
  expect(next).not.toEqual(scope)
  expect(clears().at(-1)?.makeRoom).toMatchObject(next)
  app.quit()
  buffers.release(session?.bufferLease)
})

test('a stale yield report neither wakes nor suppresses the newer revision', async () => {
  const create = vi.spyOn(attachment, 'createDocument')
  const { app, edit, deny, clears } = await handoverFixture()
  const wake = vi.spyOn(create.mock.results[0].value, 'capacityChanged')
  const old = deny()
  await edit()
  app.yielded(old)
  expect(wake).not.toHaveBeenCalled()
  const current = deny()
  expect(current).not.toEqual(old)
  expect(clears().at(-1)?.makeRoom).toMatchObject(current)
  app.quit()
})

test.each(['refused', 'failed'] as const)('a yield ending as %s leaves the next edit eligible', async reason => {
  const { app, workers, edit, deny, clears } = await handoverFixture()
  app.yielded(deny())
  await flush()
  const worker = workers[0]
  if (reason === 'failed') worker.send({ kind: 'Exit', exit: { kind: 'runtime', code: 1 } })
  else worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope() } })
  expect(clears().at(-1)).toEqual({ kind: 'clear', reason })
  await edit()
  const next = deny()
  expect(clears().at(-1)?.makeRoom).toMatchObject(next)
  app.quit()
})

test.each(['worker exit with credits', 'navigation', 'quit'])('observations stop without an immediate clear on %s', async path => {
  const create = vi.spyOn(attachment, 'createDocument')
  const { app, workers, launches, tick, clears } = await handoverFixture()
  const observe = vi.spyOn(create.mock.results[0].value, 'observe')
  const worker = workers[0]
  worker.serve()
  expect(observe).toHaveBeenCalledOnce()
  observe.mockClear()
  if (path === 'worker exit with credits') {
    const scope = worker.scope()
    const [loan] = accepted(launches[0].governor.capacity({ ...capacity, scope, slots: [capacity.slots[0]] }))
    worker.send({ kind: 'Exit', exit: { kind: 'runtime', code: 1 } })
    tick(1, 1n)
    expect(clears()).toEqual([])
    loan.release()
    await flush()
    expect(clears()).toEqual([{ kind: 'clear', reason: 'failed' }])
    app.quit()
  } else {
    if (path === 'navigation') app.editorGone()
    else app.quit()
    tick(1, 1n)
    expect(clears()).toEqual([])
  }
  expect(observe).not.toHaveBeenCalled()
})

test('a second detach has no attached project to clear', async () => {
  const { app, clears } = await handoverFixture()
  app.workspaceChanging()
  expect(clears()).toEqual([{ kind: 'clear' }])
  app.workspaceChanging()
  expect(clears()).toEqual([{ kind: 'clear' }])
})

test.each(['credits', 'settle', 'resume', 'repark', 'replacement'] as const)(
  'a page park gates clear and stops the clock through %s', async order => {
    const create = vi.spyOn(attachment, 'createDocument')
    const { workers, launches, app, clears, tick, resources, epoch, control, events, log } = await handoverFixture()
    const observe = vi.spyOn(create.mock.results[0].value, 'observe')
    const worker = workers[0]
    worker.serve()
    const old = epoch()
    observe.mockClear()
    const borrow = () => accepted(launches[0].governor.capacity({ ...capacity, scope: worker.scope(), slots: [capacity.slots[0]] }))[0]
    const loans = [borrow(), borrow()]
    worker.observe.mockClear()
    control.mockClear()
    log.line.mockClear()
    app.availability('crop')
    app.availability('crop')
    app.availability('effect')
    expect(worker.park).toHaveBeenCalledOnce()
    expect(log.line.mock.calls).toEqual([['[native-video] {"kind":"parked","view":"1","revision":"1","reason":"crop"}']])
    tick(2, 1n)
    await advance()
    expect(observe).not.toHaveBeenCalled()
    expect(worker.observe).not.toHaveBeenCalled()
    expect(clears()).toEqual([])
    loans[0].release()
    await flush()
    expect(clears()).toEqual([])
    if (order === 'replacement') {
      app.workspaceChanging()
      app.workspaceOpened()
      await flush()
      expect(workers).toHaveLength(1)
    }
    if (order === 'resume' || order === 'repark' || order === 'replacement') {
      app.availability('available')
      await flush()
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'preparing' }))
      if (order === 'repark') app.availability('color')
    }
    if (order === 'settle') {
      worker.send({ kind: 'Settled', archive: { exit: { kind: 'clean', code: 0 }, attempts: [], stderr: '', retained: [] } })
      expect(clears()).toEqual([{ kind: 'clear', reason: 'parked' }])
    }
    loans[1].release()
    await flush()
    expect(resources.snapshot().reserved_mib).toBe(0)
    const cancelled = order === 'resume' || order === 'replacement'
    expect(clears()).toEqual(cancelled ? [] : [{ kind: 'clear', reason: 'parked' }])
    expect(events.filter(e => e.kind === 'parked')).toHaveLength(Number(!cancelled))
    control.mockClear()
    app.availability('available')
    app.availability('available')
    await flush()
    expect(control.mock.calls.map(([message]) => message.kind)).toEqual(cancelled ? [] : ['preparing'])
    workers.at(-1)!.serve()
    expect(epoch()).toBeGreaterThan(old)
    expect(workers.at(-1)!.observe).toHaveBeenCalledWith(expect.objectContaining({ epoch: epoch() }))
    expect(log.line.mock.calls.filter(([s]) => s.includes('"kind":"resumed"'))).toHaveLength(order === 'repark' ? 2 : 1)
    app.quit()
  })

test('a scoped slowdown requires exactly a live view, revision and slow reason', async () => {
  const { workers, app, clears, edit } = await handoverFixture()
  const worker = workers[0]
  worker.serve()
  const active = { view: '1', revision: '1', reason: 'stall' }
  for (const invalid of [null, false, {}, 'stall', 'draw', 'none', 'denied', 'unknown', ['crop'],
    { ...active, extra: true }, { ...active, revision: 1 }, { ...active, view: 1 }, { ...active, reason: 'export' },
    { ...active, reason: 'available' }, { ...active, reason: 'none' }, { ...active, view: '01' }, { ...active, revision: '2' }]) {
    app.availability(invalid)
  }
  expect(worker.park).not.toHaveBeenCalled()
  app.availability(active)
  app.availability(active)
  expect(clears()).toEqual([{ kind: 'clear', reason: 'parked' }])
  await edit()
  worker.serve()
  app.availability(active)
  expect(worker.park).toHaveBeenCalledOnce()
  app.quit()
})

test('the editor can park before a project opens and losing the editor resets that state', async () => {
  const { workers, app, events, project } = await handoverFixture()
  app.workspaceChanging()
  app.availability('decode')
  app.workspaceOpened()
  const count = events.length
  project.edit(p => { rootComposition(p).width++ })
  app.filesChanged()
  await flush()
  expect(events).toHaveLength(count)
  app.editorGone()
  app.editorLoaded()
  await flush()
  expect(workers).toHaveLength(2)
  expect(events.at(-1)?.kind).toBe('staged')
  app.quit()
})

test('parking a denied view blocks release retries and resumption preserves the failed yield mark', async () => {
  const { app, workers, deny, clears } = await blockedView()
  const count = workers[0].stages.length
  app.availability('path')
  app.yielded({ view: '1', revision: '1' })
  await flush()
  expect(workers[0].stages).toHaveLength(count)
  app.availability('available')
  await flush()
  expect(workers[0].stages).toHaveLength(count + 1)
  deny()
  expect(clears().at(-1)).toEqual({ kind: 'clear', reason: 'denied' })
  app.quit()
})

test('inspection ignores a page condition and keeps serving edits', async () => {
  const { app, workers, project } = fixture()
  app.editorLoaded()
  await flush()
  workers[0].serve()
  app.availability('hidden')
  project.edit(p => { rootComposition(p).width++ })
  await flush()
  expect(workers[0].park).not.toHaveBeenCalled()
  expect(workers[0].stages).toHaveLength(2)
  app.quit()
})

test.each(['addon', 'bootstrap', 'lookup', 'peer', 'rights', 'adapter', 'allocation', 'bind'] as const)(
  'IOSurface %s failure diagnoses once and the byte worker serves the same document', async fault => {
    const openSurfaces = vi.fn(() => {
      if (fault === 'addon' || fault === 'bootstrap') throw Error(fault)
      return { name: 'example', accept: vi.fn(), close: vi.fn(), allocate: vi.fn() }
    })
    const send = vi.fn()
    const { app, launches, workers, log, epoch } = fixture({
      openSurfaces, viewer: { gpu: null, luid: null, send, texture: vi.fn() },
    })
    app.editorLoaded()
    await flush()
    if (fault !== 'addon' && fault !== 'bootstrap') {
      const [worker] = workers
      expect(launches[0].launch).toMatchObject({ delivery: 'shared-iosurface', maxPayloadBytes: 0n, pictureBytes: 0n })
      expect(worker.last.requireHardware).toBe(true)
      const scope = worker.scope()
      if (fault === 'rights' || fault === 'bind' || fault === 'allocation') {
        worker.send({ kind: 'Planned', body: { ...plan, scope, delivery: 'shared-iosurface', requireHardware: true } })
      }
      if (fault === 'lookup') {
        launches[0].stderr('launch failed: bootstrap lookup failed', false)
        worker.send({ kind: 'Failure', reason: { kind: 'boundary' } })
        expect(log.line.mock.calls.filter(([line]) => line.includes('bootstrap'))).toEqual([
          [expect.stringContaining('shared-iosurface unavailable (launch failed: bootstrap lookup failed), using bytes')],
        ])
      } else if (fault === 'peer') worker.send({ kind: 'Failure', reason: { kind: 'host', error: Error('peer') } })
      else if (fault === 'rights') worker.send({ kind: 'Invalid', body: { scope, command: 1n, previousSceneUsable: false, error: { host: 'rights' } } })
      else if (fault === 'adapter') worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { refused: 'adapter' } } })
      else if (fault === 'allocation') worker.send({ kind: 'Refused', body: { ...refused, scope, reason: { admissionDenied: 'refused' } },
        planDenial: { reason: 'refused', detail: 'allocation' } })
      else worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { output: { failed: 'bind' } } } })
      worker.send({ kind: 'Exit', exit: { kind: 'setup', code: 2 } })
      await flush()
      expect(worker.shutdown).toHaveBeenCalledOnce()
    }
    expect(openSurfaces).toHaveBeenCalledOnce()
    expect(log.failure.mock.calls).toEqual([[expect.stringMatching(/shared-iosurface unavailable .*using bytes/)]])
    const host = launches.at(-1)!
    const worker = workers.at(-1)!
    expect(host.launch).toMatchObject({ delivery: 'bytes', maxPayloadBytes: viewer.maxPayloadBytes })
    expect(host.rendezvous).toBeUndefined()
    expect(worker.last.requireHardware).toBe(false)
    const scope = worker.scope()
    const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
    if (grant.outputs.kind !== 'bytes') throw Error('missing byte outputs')
    worker.send({ kind: 'Ready', body: { ...ready, scope } })
    worker.send({ kind: 'Picture', release: vi.fn(), bytes: grant.outputs.views[0],
      body: { ...picture, scope, publication: { ...picture.publication, epoch: epoch() } } })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'picture', picture: expect.objectContaining({ delivery: 'bytes' }) }))
    app.quit()
    grant.fixed.release()
    grant.outputs.lease.release()
  })

test('a wire version mismatch also stops an IOSurface launch', async () => {
  const { app, workers, launches, log } = fixture({
    openSurfaces: () => ({ name: 'example', accept: vi.fn(), close: vi.fn(), allocate: vi.fn() }),
    viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() },
  })
  app.editorLoaded()
  await flush()
  workers[0].send({ kind: 'Failure', reason: { kind: 'protocol', error: new WireError('version', 'major') } })
  await flush()
  expect(launches).toHaveLength(1)
  expect(log.failure).toHaveBeenCalledWith(expect.stringContaining('version'))
  app.quit()
})

async function sharedViewer() {
  const openSurfaces = vi.fn(() => ({ name: 'test', accept: vi.fn(), close: vi.fn(), allocate: vi.fn() }))
  const f = fixture({ openSurfaces, viewer: { gpu: null, luid: null, send: vi.fn(), texture: vi.fn() } })
  f.app.editorLoaded()
  await flush()
  const [worker] = f.workers
  const { launch } = f.launches[0]
  const delivery = 'shared-iosurface'
  worker.send({ kind: 'HelloAck', body: { ...version, features: [], mode: launch.mode, delivery, limits: launch } })
  const planned = () => worker.send({ kind: 'Planned', body: { ...plan, delivery, scope: worker.scope(), requireHardware: true } })
  const serve = () => {
    planned()
    worker.send({ kind: 'Ready', body: { ...ready, scope: worker.scope(), delivery } })
  }
  return { ...f, worker, planned, serve, openSurfaces }
}

test('transfer failure after HelloAck falls back once and only the replacement uses bytes', async () => {
  const { app, launches, worker, log, openSurfaces } = await sharedViewer()
  launches[0].stderr('launch failed: decoder', false)
  expect(log.line).toHaveBeenCalledWith(expect.stringContaining('stderr launch failed: decoder'))
  worker.send({ kind: 'Failure', reason: { kind: 'host', error: Error('Mach send failed') } })
  await flush()
  expect(launches.map(h => h.launch.delivery)).toEqual(['shared-iosurface', 'bytes'])
  expect(log.failure.mock.calls).toEqual([[expect.stringContaining('Mach rendezvous or transfer')]])
  app.filesChanged()
  await flush()
  expect(launches[2].rendezvous).toBe(openSurfaces.mock.results[1].value)
  expect(launches[2].launch.delivery).toBe('shared-iosurface')
  app.quit()
})

test.each(['crash', 'protocol', 'descriptor', 'output', 'unplanned invalid', 'prior output'] as const)(
  '%s after negotiation is not an IOSurface setup failure', async fault => {
    const { worker, app, launches, log, project, planned, serve } = await sharedViewer()
    const scope = worker.scope()
    serve()
    if (fault === 'crash') worker.send({ kind: 'Failure', reason: { kind: 'boundary' } })
    else if (fault === 'protocol') worker.send({ kind: 'Failure', reason: { kind: 'protocol', error: new WireError('graph', 'scope') } })
    else {
      if (fault !== 'output') {
        project.edit(p => { rootComposition(p).width++ })
        await flush()
      }
      if (fault === 'descriptor') worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope(), reason: { refused: 'descriptor' } } })
      else if (fault === 'unplanned invalid') worker.send({ kind: 'Invalid',
        body: { scope: worker.scope(), command: 2n, previousSceneUsable: true, error: { host: 'unresolved media' } } })
      else {
        if (fault === 'prior output') planned()
        worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { output: { failed: 'copy' } } } })
      }
    }
    await flush()
    expect(launches).toHaveLength(1)
    expect(log.failure).not.toHaveBeenCalledWith(expect.stringContaining('using bytes'))
    app.quit()
  })

test('the retired shared worker cannot start a second fallback while its replacement is preparing', async () => {
  const { worker, log, app, launches } = await sharedViewer()
  worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope(), reason: { refused: 'adapter' } } })
  worker.send({ kind: 'Failure', reason: { kind: 'host', error: Error('retirement') } })
  await flush()
  expect(log.failure.mock.calls).toEqual([[expect.stringContaining('hardware adapter')]])
  expect(launches.map(h => h.launch.delivery)).toEqual(['shared-iosurface', 'bytes'])
  app.quit()
})

test('detaching during fallback cancels the byte retry for the next document', async () => {
  const { app, worker, launches } = await sharedViewer()
  worker.send({ kind: 'Failure', reason: { kind: 'host', error: Error('transfer') } })
  app.editorGone()
  app.editorLoaded()
  await flush()
  expect(launches.map(h => h.launch.delivery)).toEqual(['shared-iosurface', 'shared-iosurface'])
  app.quit()
})

test('a superseded launch cannot replace its successor on late transfer failure', async () => {
  const { worker, app, launches } = await sharedViewer()
  app.filesChanged()
  await flush()
  expect(launches).toHaveLength(2)
  worker.send({ kind: 'Failure', reason: { kind: 'host', error: Error('old worker') } })
  await flush()
  expect(launches).toHaveLength(2)
  app.quit()
})

test('an early exit after detachment cannot disable the next launch', async () => {
  const { app, workers } = fixture()
  app.editorLoaded()
  await flush()
  app.editorGone()
  workers[0].send({ kind: 'Failure', reason: { kind: 'boundary' } })
  app.editorLoaded()
  await flush()
  expect(workers).toHaveLength(2)
  app.quit()
})

test('viewer preferences replace the paused stage on the serving worker without a clear', async () => {
  let change!: Parameters<NonNullable<Desktop['watchResolution']>>[0]
  const f = fixture({
    viewer: { ...device(), send: vi.fn(), texture: vi.fn() },
    watchResolution(read) { change = read; read('quarter') },
  })
  f.app.editorLoaded()
  await flush()
  const w = f.workers[0]
  w.serve()
  await flush()
  const first = w.last
  for (const value of ['half', 'full', 'quarter'] as const) {
    change(value)
    await flush()
    w.serve()
    await flush()
  }
  expect(f.workers).toEqual([w])
  expect(w.stages).toEqual([4, 2, 1, 4].map((renderDivisor, i) =>
    ({ ...first, renderDivisor, revision: first.revision + BigInt(i) })))
  expect(w.observe.mock.calls).toEqual(w.stages.map(() =>
    [expect.objectContaining({ playing: false, audibleUs: 0n })]))
  expect(w.park).not.toHaveBeenCalled()
  expect(w.shutdown).not.toHaveBeenCalled()
  expect(f.control.mock.calls.map(([m]) => m.kind)).toEqual(w.stages.flatMap(() => ['preparing', 'open']))
  f.app.quit()
})

test('inspection never subscribes to viewer resolution and always stages the native size', async () => {
  const watchResolution = vi.fn((change: (value: 'quarter') => void) => change('quarter'))
  const f = fixture({ watchResolution })
  f.app.editorLoaded()
  await flush()
  expect(watchResolution).not.toHaveBeenCalled()
  expect(f.workers[0].last.renderDivisor).toBe(1)
  f.app.quit()
})

async function sharedScene() {
  const delivery = 'shared-d3d11'
  const resolve = vi.fn<Desktop['resolve']>(async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }))
  const f = fixture({ delivery, viewer: { ...device(), send: vi.fn(), texture: vi.fn() }, resolve })
  f.app.editorLoaded()
  await flush()
  const worker = f.workers[0]
  const { governor } = f.launches[0]
  const ids = stagedVideos(worker.last).map(v => v.layerId)
  const size = [256, 512]
  const area = size.map(w => w * w)
  function clips() {
    return stagedVideos(worker.last).map((video, slot) => ({ ...plan.clips[slot], ...video }))
  }
  function quote() {
    const scope = worker.scope()
    const slots = clips().map(({ slot, decodePath }) => ({
      slot, width: size[slot], height: size[slot], codedPixels: BigInt(area[slot]), inputBytes: BigInt(area[slot] * 8),
      sourceKind: decodePath.lane === 'sw' ? 'planes' as const : 'd3d11' as const,
    }))
    const body: typeof plan = { ...plan, scope, delivery, requireHardware: true, clips: clips(), slots }
    const answer = governor.plan(body, new Map())
    worker.send({ kind: 'Planned', body })
    if ('reason' in answer) {
      const reason = { admissionDenied: answer.reason }
      worker.send({ kind: 'Refused', body: { ...refused, scope, reason }, planDenial: answer })
      worker.send({ kind: 'Ended', body: { ...ended, scope, reason }, planDenial: answer })
    }
    return { answer, scope, slots }
  }
  function serve() {
    const { answer, scope, slots } = quote()
    const grant = accepted(answer)
    worker.send({ kind: 'Ready', body: { ...ready, delivery, scope, outputCount: viewer.outputCount } })
    const loans = governor.capacity({ ...capacity, scope, slots })
    function release() {
      if (Array.isArray(loans)) for (const loan of loans) loan.release()
      grant.fixed.release()
      grant.outputs.lease.release()
    }
    return { loans, scope, slots, release }
  }
  return { ...f, quote, serve, worker, resolve, ids, area, lanes: () => clips().map(c => c.decodePath.lane) }
}

test.each(['sessions', 'area'] as const)('%s excess restages once, charges the mixed batch and reverses on edits', async bound => {
  const { worker, resolve, quote, serve, settings, area, preview, resources, control, events, lanes, ids, project, log } = await sharedScene()
  const hardware = ['d3d11va', 'd3d11va']
  const total = area[0] + area[1]
  settings.preview_gpu_sessions = 2
  settings.preview_gpu_pixel_area = total
  const first = serve()
  expect(lanes()).toEqual(hardware)
  expect(accepted(first.loans)).toHaveLength(2)
  expect(worker.stages).toHaveLength(1)
  if (bound === 'sessions') settings.preview_gpu_sessions = 1
  else settings.preview_gpu_pixel_area = area[1]
  const edit = async () => { project.edit(p => { rootComposition(p).width++ }); await flush() }
  await edit()
  const original = worker.last
  resolve.mockClear()
  expect(quote().answer).toMatchObject({ reason: bound })
  await flush()
  expect(worker.park).not.toHaveBeenCalled()
  expect(worker.stages).toHaveLength(3)
  expect(worker.last.revision).toBe(original.revision)
  expect(resolve).not.toHaveBeenCalled()
  expect(lanes()).toEqual(['sw', 'd3d11va'])
  first.release()
  const mixed = serve()
  expect(accepted(mixed.loans)).toHaveLength(2)
  expect(mixed.slots.map(s => s.sourceKind)).toEqual(['planes', 'd3d11'])
  expect(preview.snapshot()).toMatchObject({ sessions: { used: 1 }, codedPixelArea: { used: area[1] } })
  const decoder = (i: number, storage: 'copy' | 'shared') =>
    Math.ceil(previewDecoderMiB(area[i], storage)) + Math.ceil(Number(mixed.slots[i].inputBytes) / MIB)
  const fixed = [plan.sceneBytes + plan.targetBytes, plan.readbackBytes, plan.outputBytes * BigInt(viewer.outputCount)]
    .reduce((sum, n) => sum + Math.ceil(Number(n) / MIB), 0)
  expect(resources.snapshot().reserved_mib).toBe(fixed + decoder(0, 'copy') + decoder(1, 'shared'))
  const degrade = { bounds: [bound], layerIds: [ids[0]], asked: { sessions: 2, area: total },
    limits: { sessions: settings.preview_gpu_sessions, area: settings.preview_gpu_pixel_area } }
  expect(events.at(-1)).toMatchObject({ kind: 'serving', degrade })
  expect(log.line).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(degrade.layerIds)))
  settings.preview_gpu_sessions = 2
  settings.preview_gpu_pixel_area = total
  await edit()
  expect(lanes()).toEqual(hardware)
  mixed.release()
  const restored = serve()
  expect(accepted(restored.loans)).toHaveLength(2)
  expect(worker.stages).toHaveLength(4)
  expect(events.filter(e => e.kind === 'denied')).toEqual([])
  expect(control).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'clear' }))
  restored.release()
})

test.each(['sessions', 'area'] as const)('%s contention offers a yield and the release retries every source in hardware', async bound => {
  const { worker, serve, preview, settings, area, control, events, lanes } = await sharedScene()
  settings.preview_gpu_sessions = bound === 'sessions' ? 2 : 3
  settings.preview_gpu_pixel_area = area[0] + area[1] + Number(bound === 'sessions')
  const pixi = preview.reserve('pixi', { width: 1, height: 1 }, 1)
  const blocked = serve()
  expect(blocked.loans).toMatchObject({ reason: bound })
  blocked.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope: blocked.scope, reason: { admissionDenied: bound } } })
  await flush()
  expect(worker.stages).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({ kind: 'denied', reason: { admissionDenied: bound } })
  expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ makeRoom: expect.any(Object) }))
  preview.release(pixi)
  await flush()
  expect(worker.stages).toHaveLength(2)
  expect(lanes()).toEqual(['d3d11va', 'd3d11va'])
  const retry = serve()
  expect(retry.scope.revision).toBe(blocked.scope.revision)
  expect(accepted(retry.loans)).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ kind: 'serving', degrade: undefined })
  retry.release()
})

test.each(['bytes', 'resource'] as const)('a degraded %s denial stays quiet and wakes directly into the mix until limits change', async reason => {
  const { worker, quote, settings, limits, events, lanes, background, buffers, resolve } = await sharedScene()
  settings.preview_gpu_sessions = 1
  const blocker = buffers.reserve('motif', 1)
  background(2)
  if (reason === 'bytes') limits.bytes = 1
  else limits.memory = 2
  expect(quote().answer).toMatchObject({ reason: 'sessions' })
  await flush()
  resolve.mockClear()
  for (let attempt = 2; attempt <= 3; ++attempt) {
    expect(lanes()).toEqual(['sw', 'd3d11va'])
    expect(quote().answer).toMatchObject({ reason })
    await flush()
    expect(events.at(-1)).toMatchObject({ kind: 'denied', reason: { admissionDenied: reason } })
    expect(worker.stages).toHaveLength(attempt)
    expect(resolve).not.toHaveBeenCalled()
    if (attempt === 3) settings.preview_gpu_sessions++
    if (attempt === 2) buffers.release(blocker)
    else if (reason === 'resource') background(1)
    else {
      limits.bytes++
      buffers.release(buffers.reserve('motif', 1))
    }
    await flush()
  }
  expect(worker.stages).toHaveLength(4)
  expect(lanes()).toEqual(['d3d11va', 'd3d11va'])
})

function titles(send?: (message: PictureCommand) => void) {
  const requests: PictureCommand[] = []
  const f = fixture({ viewer: { gpu: null, luid: null, send(message) {
    if (message.kind === 'describe' || message.kind === 'raster' || message.kind === 'forget') {
      requests.push(message)
      send?.(message)
    }
  }, texture: vi.fn() } })
  const { project, app } = f
  const root = rootComposition(project.project)
  const base = root.tracks[0].layers[0]
  const make = (id: string, content: string) => ({ ...base, id, params: textParamsDefault(content, root) })
  const child = Object.values(project.project.compositions).find(c => c !== root)!
  child.tracks[0].layers = [make('inside', 'Tide')]
  root.tracks[0].layers = [make('first', 'Tide'), make('next', 'Moon'), { ...make('off', 'Wind'), enabled: false }]
  root.tracks[1].layers = [make('hidden', 'Rain')]
  root.transitions = []
  const title = (p: typeof project.project) => rootComposition(p).tracks[0].layers[0].params as TextParams
  const descriptions = () => requests.filter(r => r.kind === 'describe')
  const pulls = () => requests.filter(r => r.kind === 'raster')
  async function reply(picture: unknown, id = descriptions().at(-1)!.id) {
    app.textAnswer!({ kind: 'description', id, picture })
    await flush()
  }
  app.editorLoaded()
  return { ...f, requests, descriptions, pulls, reply, title }
}

const tile = { key: 'a', width: 2, height: 1, frame: { x: -0.25, y: 1, width: 2.5, height: 3 } }

test('the reachable texts share both description and worker key, then only the edited title changes', async () => {
  const { app, project, title, workers, launches, reply, descriptions, pulls, control, requests } = titles()
  await flush()
  expect(descriptions().map(r => r.text.content)).toEqual(['Tide'])
  const first = descriptions()[0]
  await reply(tile)
  await reply(null)
  const worker = workers[0]
  const get = (id: string) => worker.last.pictures![id]!
  const key = get('first').key
  expect(launches[0].launch.storeBytes).toBe(viewer.storeBytes)
  expect(worker.last.pictures).toEqual({ first: { ...tile, key }, inside: { ...tile, key }, next: null })
  expect(pulls()).toEqual([])
  const pending = launches[0].pullPicture!(get('inside'), new AbortController().signal)
  expect(pulls()).toEqual([{ kind: 'raster', id: expect.any(String), description: first.id }])
  const bytes = new Uint8Array(tile.width * tile.height * 4)
  app.textAnswer!({ id: pulls()[0].id, kind: 'pixels', bytes })
  expect(await pending).toBe(bytes)
  worker.serve()
  requests.length = 0
  project.edit(p => {
    const t = title(p)
    t.intro = 'SlideDown'
    t.outro = 'FadeOut'
    t.opacity = { mode: 'Static', value: 0.3 }
    t.transform.rotation_deg = { mode: 'Static', value: 15 }
    rootComposition(p).tracks[0].layers[0].t_end_us++
  })
  await flush()
  expect(worker.stages).toHaveLength(2)
  expect(get('first').key).toBe(key)
  expect(requests).toEqual([])
  worker.serve()
  for (const [i, patch] of [{ content: 'Mist' }, { letter_spacing: 2 }, { box_w: 100 }].entries()) {
    project.edit(p => Object.assign(title(p), patch))
    await flush()
    expect(descriptions()).toHaveLength(i + 1)
    expect(descriptions()[i].text).toMatchObject(patch)
    await reply({ ...tile, key: 'edit' + i })
    expect(get('first').key).not.toBe(get('inside').key)
    expect(get('inside').key).toBe(key)
    worker.serve()
  }
  const revision = worker.last.revision
  const old = get('first').key
  const fonts = { kind: 'fonts', ids: [descriptions().at(-1)!.id] }
  app.textAnswer!(fonts)
  await flush()
  expect(descriptions()).toHaveLength(4)
  await reply({ ...tile, key: 'new face' })
  expect(get('first').key).not.toBe(old)
  expect(worker.last.revision).toBe(revision)
  worker.serve()
  app.textAnswer!(fonts)
  await flush()
  expect(descriptions()).toHaveLength(4)
  expect(worker.park).not.toHaveBeenCalled()
  expect(workers).toHaveLength(1)
  expect(control.mock.calls.flat().map(m => m.kind)).not.toContain('clear')
})

test('a constant keyed fill describes its ink and empty keys refuse without a page request', async () => {
  const { project, title, descriptions, events, workers, reply } = titles()
  await flush()
  await reply(tile)
  await reply(null)
  workers[0].serve()
  const value = { r: 7, g: 35, b: 85, a: 120 }
  project.edit(p => {
    title(p).color = { mode: 'Keyframed', extrapolate: HOLD_EXTRAPOLATION,
      value: [{ id: 'ink', t_us: 0, value, segment: { kind: 'Linear' },
        continuity: 'Broken', in: inIdentity(), out: outIdentity() }] }
  })
  await flush()
  expect(descriptions().at(-1)?.text.color).toEqual(value)
  await reply({ ...tile, key: 'ink' })
  workers[0].serve()
  project.edit(p => {
    title(p).color = { mode: 'Keyframed', extrapolate: HOLD_EXTRAPOLATION, value: [] }
  })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextColor' } } })
  expect(descriptions()).toHaveLength(3)
})

test('a lost page during send refuses without leaving a pending request', async () => {
  const { events, requests, launches } = titles(() => { throw Error('detached') })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextUnavailable' } } })
  expect(requests.map(r => r.kind)).toEqual(['describe', 'forget'])
  expect(launches).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test('a font change retires a pending stage and its pull before requesting a new layout', async () => {
  const { app, workers, requests, descriptions, launches, pulls, reply, events } = titles()
  await flush()
  await reply(tile)
  await reply(null)
  const worker = workers[0]
  const revision = worker.last.revision
  const pull = launches[0].pullPicture!
  const controller = new AbortController()
  worker.park.mockImplementation(() => { controller.abort(); return true })
  const unknown = pull({ key: 0n, width: 2, height: 1 }, controller.signal)
  expect(pulls()).toEqual([])
  expect(await unknown).toBeNull()
  const pending = pull(worker.last.pictures!.first!, controller.signal)
  app.textAnswer!({ kind: 'fonts', ids: [descriptions()[0].id] })
  await flush()
  expect(worker.park).toHaveBeenCalledOnce()
  expect(await pending).toBeNull()
  expect(requests.at(-1)).toMatchObject({ kind: 'describe', text: { content: 'Tide' } })
  app.textAnswer!({ kind: 'pixels', id: pulls()[0].id, bytes: new Uint8Array(8) })
  await reply({ ...tile, key: 'changed' })
  expect(worker.stages.map(s => s.revision)).toEqual([revision, revision])
  expect(events.map(e => e.kind)).not.toContain('refused')
  expect(vi.getTimerCount()).toBe(0)
})

test('only a matching description can complete preparation', async () => {
  const { app, events, descriptions, requests, launches } = titles()
  await flush()
  const id = descriptions()[0].id
  for (const answer of [null, { kind: 'fonts', ids: 5 }, { kind: 'fonts', ids: [id] }]) app.textAnswer!(answer)
  app.textAnswer!({ kind: 'unavailable', id, picture: tile })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextUnavailable' } } })
  expect(requests.at(-1)).toEqual({ kind: 'forget', ids: [id] })
  expect(launches).toEqual([])
})

test('supersession, duplicate answers, reload and silence never complete another request', async () => {
  const { app, events, workers, requests, project, title, descriptions, reply, control } = titles()
  await flush()
  const first = descriptions()[0]
  project.edit(p => { title(p).content = 'Snow' })
  await flush()
  expect(requests).toContainEqual({ kind: 'forget', ids: [first.id] })
  const second = descriptions().at(-1)!
  expect(second.text.content).toBe('Snow')
  await reply(tile, first.id)
  expect(descriptions()).toHaveLength(2)
  await reply(tile, second.id)
  const third = descriptions().at(-1)!
  await reply(null, second.id)
  expect(descriptions()).toHaveLength(3)
  control.mockClear()
  app.editorGone()
  expect(control).not.toHaveBeenCalled()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextPageGone' } } })
  app.editorLoaded()
  await flush()
  await reply(tile, third.id)
  expect(descriptions()).toHaveLength(4)
  await vi.advanceTimersByTimeAsync(viewer.textDeadlineMs)
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextTimeout' } } })
  await reply(tile)
  expect(workers).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test('distinct keys over the cache budget and shared placements stage without pulls', async () => {
  const { workers, pulls, events, reply, project, title } = titles()
  const full = { ...tile, width: maxPictureSide, height: Number(viewer.storeBytes / 4n) / maxPictureSide }
  await flush()
  await reply(full)
  await reply({ ...full, frame: { ...tile.frame, x: 50 } })
  const worker = workers[0]
  expect(worker.last.pictures!.next).toEqual({ ...worker.last.pictures!.first, frame: { ...tile.frame, x: 50 } })
  worker.serve()
  project.edit(p => { title(p).content = 'Beach' })
  await flush()
  await reply({ ...tile, key: 'extra' })
  expect(events.at(-1)?.kind).toBe('staged')
  expect(pulls()).toEqual([])
  expect(worker.stages).toHaveLength(2)
  expect(worker.park).not.toHaveBeenCalled()
  expect(worker.last.policy).toMatchObject({ pictureLead: viewer.policy.pictureLead, pictureBehind: viewer.policy.pictureBehind })
})

test.each([
  ['TextKey', { key: 1 }], ['TextKey', { key: '' }],
  ['TextExtent', { width: 0 }], ['TextExtent', { height: -1 }], ['TextExtent', { width: 1.5 }],
  ['TextExtent', { width: maxPictureSide + 1 }], ['TextExtent', { height: maxPictureSide + 1 }],
  ['TextExtent', { width: maxPictureSide, height: Number(maxSupplyBytes / 4n) / maxPictureSide + 1 }],
  ['TextFrame', { frame: undefined }], ['TextFrame', { frame: { ...tile.frame, x: NaN } }],
  ['TextFrame', { frame: { ...tile.frame, y: Infinity } }], ['TextFrame', { frame: { ...tile.frame, width: Infinity } }],
  ['TextFrame', { frame: { ...tile.frame, height: Infinity } }], ['TextFrame', { frame: { ...tile.frame, width: 0 } }],
  ['TextFrame', { frame: { ...tile.frame, height: -1 } }],
])('invalid page data refuses %s for %j before launch', async (other, patch) => {
  const { reply, events, launches } = titles()
  await flush()
  await reply({ ...tile, ...patch })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other } } })
  expect(launches).toEqual([])
})

test.each([{ width: 1 }, { height: 3 }])('conflicting extents for one key refuse before stage %j', async patch => {
  const { reply, events, launches } = titles()
  await flush()
  await reply(tile)
  await reply({ ...tile, ...patch })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextConflict' } } })
  expect(launches).toEqual([])
})

test('a font refresh cannot resize a key already resident on the worker', async () => {
  const { app, descriptions, reply, events, workers } = titles()
  await flush()
  await reply(tile)
  await reply(null)
  workers[0].serve()
  app.textAnswer!({ kind: 'fonts', ids: [descriptions()[0].id] })
  await flush()
  await reply({ ...tile, height: 3 })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextConflict' } } })
  expect(workers[0].stages).toHaveLength(1)
})

test.each(['short', 'wrong type', 'silent', 'aborted', 'unavailable'] as const)('a %s raster reply never supplies pixels', async mode => {
  const { app, events, reply, launches, workers, pulls } = titles()
  await flush()
  await reply(tile)
  await reply(null)
  const controller = new AbortController()
  const result = launches[0].pullPicture!(workers[0].last.pictures!.first!, controller.signal)
  const check = mode === 'aborted' ? expect(result).resolves.toBeNull()
    : expect(result).rejects.toThrow(mode === 'silent' ? 'TextTimeout' : 'TextPixels')
  const id = pulls()[0].id
  if (mode === 'silent') await vi.advanceTimersByTimeAsync(viewer.textDeadlineMs)
  if (mode === 'aborted') controller.abort()
  app.textAnswer!({ id, kind: mode === 'unavailable' ? 'unavailable' : 'pixels', bytes: mode === 'short' ? new Uint8Array(7)
    : mode === 'wrong type' ? new Uint8ClampedArray(8) : new Uint8Array(8) })
  await check
  expect(events.at(-1)?.kind).toBe('staged')
})

test('inspection leaves text decisions to the adapter without contacting a page', async () => {
  const { project, app, launches, workers } = fixture()
  const root = rootComposition(project.project)
  root.tracks[0].layers[0].params = textParamsDefault('Frost', root)
  app.editorLoaded()
  await flush()
  expect(app.textAnswer).toBeUndefined()
  expect(launches[0].pullPicture).toBeUndefined()
  expect(workers[0].last.pictures).toBeUndefined()
})

test('a failed face refuses immediately and leaves no request for page loss to refuse again', async () => {
  const { app, descriptions, events, requests, launches } = titles()
  await flush()
  const { id } = descriptions()[0]
  app.textAnswer!({ kind: 'faceUnavailable', id })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'TextFaceUnavailable' } } })
  expect(requests.at(-1)).toEqual({ kind: 'forget', ids: [id] })
  expect(launches).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
  app.editorGone()
  expect(events.filter(e => e.kind === 'refused')).toHaveLength(1)
})

test('retired titles release their page styles and keys and need a fresh description on return', async () => {
  const { app, project, requests, pulls, descriptions, launches, workers, reply } = titles()
  await flush()
  await reply(tile)
  await reply({ ...tile, key: 'b' })
  const worker = workers[0]
  const moon = worker.last.pictures!.next!
  worker.serve()
  project.edit(p => { rootComposition(p).tracks[0].layers[1].enabled = false })
  await flush()
  const forget = { kind: 'forget', ids: [descriptions()[1].id] }
  expect(requests).not.toContainEqual(forget)
  const pending = launches[0].pullPicture!(moon, new AbortController().signal)
  expect(pulls()[0].description).toBe(descriptions()[1].id)
  app.textAnswer!({ kind: 'pixels', bytes: new Uint8Array(8), id: pulls()[0].id })
  expect(await pending).toEqual(new Uint8Array(8))
  worker.send({ kind: 'Ended', body: { ...ended, scope: worker.scope(worker.stages[0]), reason: 'replaced' } })
  expect(requests.at(-1)).toEqual(forget)
  expect(await launches[0].pullPicture!(moon, new AbortController().signal)).toBeNull()
  expect(pulls()).toHaveLength(1)
  worker.serve()
  project.edit(p => { rootComposition(p).tracks[0].layers[1].enabled = true })
  await flush()
  expect(descriptions().map(r => r.text.content)).toEqual(['Tide', 'Moon', 'Moon'])
  await reply({ ...tile, key: 'b' })
  expect(worker.last.pictures!.next!.key).not.toBe(moon.key)
})

test('changing projects releases all page styles, bindings and interned keys', async () => {
  const { app, requests, pulls, descriptions, launches, workers, reply } = titles()
  await flush()
  await reply(tile)
  await reply(null)
  const old = workers[0].last.pictures!.first!
  workers[0].serve()
  app.workspaceChanging()
  expect(requests.at(-1)).toEqual({ kind: 'forget', ids: descriptions().map(r => r.id) })
  const retired = launches[0].pullPicture!(old, new AbortController().signal)
  expect(pulls()).toEqual([])
  expect(await retired).toBeNull()
  app.workspaceOpened()
  await flush()
  expect(descriptions()).toHaveLength(3)
  await reply(tile)
  await reply(null)
  expect(workers[1].last.pictures!.first!.key).not.toBe(old.key)
})

test('an answer followed immediately by detach cannot continue or seed the next project', async () => {
  const { app, descriptions, requests } = titles()
  await flush()
  const id = descriptions()[0].id
  app.textAnswer!({ kind: 'description', id, picture: tile })
  app.workspaceChanging()
  await flush()
  expect(requests).toEqual([descriptions()[0], { kind: 'forget', ids: [id] }])
})

test.each(['answer', 'failure', 'cancel after invalid answer'])(
  'an older pull and a new description settle independently on %s', async mode => {
    const { app, project, title, workers, launches, reply, pulls, requests, events } = titles()
    await flush()
    await reply(tile)
    await reply(null)
    const worker = workers[0]
    const { launch } = launches[0]
    worker.send({ kind: 'HelloAck', body: { ...version, features: [], mode: launch.mode, delivery: 'bytes', limits: launch } })
    worker.serve()
    const controller = new AbortController()
    const pull = launches[0].pullPicture!(worker.last.pictures!.first!, controller.signal)
    const id = pulls()[0].id
    project.edit(p => { title(p).content = 'Swell' })
    await flush()
    expect(requests.at(-1)).toMatchObject({ kind: 'describe', text: { content: 'Swell' } })
    const bytes = new Uint8Array(8)
    if (mode === 'answer') app.textAnswer!({ kind: 'pixels', id, bytes })
    else {
      if (mode === 'cancel after invalid answer') app.textAnswer!({ kind: 'unavailable', id })
      controller.abort()
      if (mode === 'failure') worker.send({ kind: 'Failure', reason: { kind: 'boundary' } })
    }
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
    expect(await pull).toBe(mode === 'answer' ? bytes : null)
    await reply({ ...tile, key: 'fresh' })
    expect(workers.at(-1)!.last.pictures!.first!.key).not.toBe(worker.stages[0].pictures!.first!.key)
    expect(workers).toHaveLength(mode === 'failure' ? 2 : 1)
    expect(events.map(e => e.kind)).not.toContain('refused')
    expect(vi.getTimerCount()).toBe(0)
  })

test('a failed new description leaves the old title answerable through retirement', async () => {
  const { app, workers, launches, descriptions, pulls, requests, project, reply } = titles()
  await flush()
  await reply(tile)
  await reply({ ...tile, key: 'moon' })
  const worker = workers[0]
  const old = worker.last.pictures!.next!
  worker.serve()
  const id = descriptions()[1].id
  project.edit(p => {
    const text = rootComposition(p).tracks[0].layers[1].params as TextParams
    text.content = 'Fog'
  })
  await flush()
  await reply({ ...tile, width: 0 })
  expect(requests).not.toContainEqual({ kind: 'forget', ids: [id] })
  const result = launches[0].pullPicture!(old, new AbortController().signal)
  expect(pulls().at(-1)?.description).toBe(id)
  app.textAnswer!({ kind: 'pixels', id: pulls().at(-1)!.id, bytes: new Uint8Array(8) })
  expect(await result).toEqual(new Uint8Array(8))
  worker.send({ kind: 'Ended', body: { ...ended, scope: worker.scope() } })
  expect(requests.at(-1)).toEqual({ kind: 'forget', ids: [id] })
})

test('the serving raster failure immediately gives the page back with its layer and reason', async () => {
  const { workers, reply, events, control } = titles()
  await flush()
  await reply(tile)
  await reply({ ...tile, key: 'moon' })
  const worker = workers[0]
  worker.serve()
  const picture = { key: worker.last.pictures!.next!.key, reason: 'TextPixels' }
  worker.send({ kind: 'Ended', body: { ...ended, scope: worker.scope(), reason: { refused: { picture } } } })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { picture: { ...picture, layerId: 'next' } } } })
  expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'refused' })
})

function preparedTitle() {
  const { p } = timeline()
  const root = rootComposition(p)
  root.tracks[0].layers[0].params = textParamsDefault('Beacon', root)
  const forgotten: string[] = []
  let id: string
  const text = createPictures(command => {
    if (command.kind === 'describe') {
      id = command.id
      text.receive({ kind: 'description', id, picture: tile })
    } else if (command.kind === 'forget') forgotten.push(...command.ids)
  }, vi.fn(), vi.fn(), vi.fn())
  const signal = new AbortController().signal
  const preparation = text.prepare(projectPicture(p, 1).compositions, signal)
  return { preparation, text, forgotten, id: id!, replace: () => text.prepare({}, signal) }
}

test('the next preparation forgets an unsent description exactly once', async () => {
  const { preparation, replace, forgotten, id } = preparedTitle()
  await preparation
  expect(forgotten).toEqual([])
  await replace()
  expect(forgotten).toEqual([id])
  await replace()
  expect(forgotten).toEqual([id])
})

test('a restaged preparation keeps its description until both commands release it', async () => {
  const { preparation, text, replace, forgotten, id } = preparedTitle()
  const pictures = await preparation
  const first = text.hold(pictures)
  const second = text.hold(pictures)
  await replace()
  first()
  expect(forgotten).toEqual([])
  second()
  expect(forgotten).toEqual([id])
})

const dial = { width: 4, height: 3, frames: 3, startUs: { num: 5, den: 3 }, rate: { num: 2, den: 7 } }
const dialKey = '../dial'
const plateKey = 'plate'
function withMotifs() {
  const bake = bakeStore(dialKey, plateKey)
  const commands: PictureCommand[] = []
  const requests: Extract<PictureCommand, { kind: 'motifs' }>[] = []
  let describe = ({ view, grid }: MotifInput): MotifDecision =>
    ({ ...dial, cacheKey: String(view.props.content), grid })
  const f = fixture({ motifStore: bake.motifStore, viewer: { gpu: null, luid: null, texture: vi.fn(), send(message) {
    if (message.kind === 'bake' || message.kind === 'forget') commands.push(message)
    if (message.kind === 'motifs') {
      requests.push(message)
      f.app.textAnswer!({ kind: 'sequences', id: message.id, decisions: message.layers.map(describe) })
    } else if (message.kind === 'describe') f.app.textAnswer!({ kind: 'description', id: message.id, picture: tile })
  } } })
  const p = f.project.project
  p.motifs.dial = { uid: 'dial', revision: null, from: null }
  const root = rootComposition(p)
  const base = root.tracks[0].layers[0]
  const media = Object.keys(p.media_pool)[0]
  p.media_pool[media].file_hash_blake3 = 'sea'
  const make = (id: string, content = dialKey) => ({ ...base, id, params: motifLayerParams('dial', { content, media }) })
  root.tracks[0].layers = [make('one'), { ...make('off'), enabled: false },
    { ...base, id: 'title', params: textParamsDefault('Tide', root) }]
  root.tracks[1].layers = [make('hidden')]
  root.transitions = []
  const group = Object.values(p.compositions).find(c => c !== root)!
  group.fps = { num: 25, den: 1 }
  group.tracks[0].layers = [make('inside'), make('other', plateKey)]
  return { ...f, bake, root, media, requests, commands, setDescribe(value: typeof describe) { describe = value } }
}

test('Motif Stage and read refusals wait for exactly the named frames on the same revision', async () => {
  const { app, events, workers, requests, root, control, project, media, bake, log } = withMotifs()
  const { store, write, discover, workspace, capture, root: dir } = bake
  for (const n of [0, 2, 3, 7]) await write(dialKey, n)
  await discover()
  const inventory = vi.spyOn(store, 'inventory')
  const has = vi.spyOn(store, 'has')
  app.editorLoaded()
  await flush()
  expect(requests[0].layers.map(l => l.layerId)).toEqual(['one', 'inside', 'other'])
  expect(requests[0].layers[1]).toMatchObject({ grid: root.fps, listed: true, view: { media_keys: { media: 'sea' } } })
  const worker = workers[0]
  const staged = worker.last
  const one = staged.sequences!.one!
  expect(staged.project).not.toHaveProperty('motifs')
  expect(one).toEqual({ ...dial, key: expect.any(BigInt), directory: dirname(motifFrameStem(dir, hashCacheKey(dialKey), 0)),
    grid: root.fps, startUs: { num: 5n, den: 3n }, rate: { num: 2n, den: 7n } })
  expect(staged.sequences!.inside).toEqual(one)
  expect(new Set([one.key, staged.sequences!.other!.key, staged.pictures!.title!.key]).size).toBe(3)
  expect(inventory).not.toHaveBeenCalled()
  expect(has).not.toHaveBeenCalled()
  const missing = { key: staged.sequences!.other!.key, layer: 'other', ranges: [{ start: 0, end: 1 }, { start: 2, end: 3 }] }
  const reason = { refused: { absent: missing } }
  worker.send({ kind: 'Refused', body: { ...refused, scope: { ...worker.scope(), session: 0n }, reason } })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason })
  expect(log.failure).toHaveBeenCalledWith(expect.stringContaining('absent layer other frames [0, 1), [2, 3)'))
  expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'refused' })
  await write(dialKey, 1)
  await write(plateKey, 2)
  await discover()
  await flush()
  expect(requests).toHaveLength(1)
  await write(plateKey, 0)
  await discover()
  await flush()
  expect(workspace.snapshot().coverage[plateKey]).toEqual([0, 2])
  expect(worker.stages.map(s => s.revision)).toEqual([staged.revision, staged.revision])
  worker.serve()
  const lost = { refused: { absent: { key: one.key, layer: 'one', ranges: [{ start: 2, end: 3 }] } } }
  const report = vi.spyOn(store, 'reportMiss')
  worker.send({ kind: 'Ended', body: { ...ended, scope: worker.scope(), reason: lost } })
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: lost })
  expect(log.failure).toHaveBeenCalledWith(expect.stringContaining('absent layer one frames [2, 3)'))
  expect(workspace.snapshot().coverage[dialKey]).toEqual([0, 1, 3, 7])
  await write(dialKey, 4)
  await discover()
  await flush()
  expect(report).toHaveBeenCalledExactlyOnceWith(hashCacheKey(dialKey), 2)
  expect(worker.stages).toHaveLength(2)
  await write(dialKey, 2)
  await discover()
  await flush()
  expect(worker.stages.map(s => s.revision)).toEqual([staged.revision, staged.revision, staged.revision])
  expect(worker.last.sequences).toEqual(staged.sequences)
  project.edit(p => { p.media_pool[media].file_hash_blake3 = 'new' })
  await flush()
  expect(requests.at(-1)!.layers[0].view.media_keys).toEqual({ media: 'new' })
  expect(capture.persist).not.toHaveBeenCalled()
  app.quit()
})

test('a Stage with no Motif drops the coverage wait but keeps directory keys for later edits', async () => {
  const { app, project, requests, workers, bake } = withMotifs()
  await bake.discover()
  app.editorLoaded()
  await flush()
  const worker = workers[0]
  const original = worker.last.sequences!
  const absent = { key: original.one!.key, layer: 'one', ranges: [{ start: 0, end: 1 }] }
  worker.send({ kind: 'Refused', body: { ...refused, scope: { ...worker.scope(), session: 0n }, reason: { refused: { absent } } } })
  project.edit(p => {
    for (const c of Object.values(p.compositions)) for (const t of c.tracks)
      for (const l of t.layers) if (l.params.kind === 'Motif') l.enabled = false
  })
  await flush()
  expect(requests).toHaveLength(1)
  expect(worker.last.sequences).toBeUndefined()
  const staged = worker.stages.length
  await bake.write(dialKey, 0)
  await bake.discover()
  await flush()
  expect(worker.stages).toHaveLength(staged)
  project.edit(p => {
    for (const c of Object.values(p.compositions)) for (const t of c.tracks)
      for (const l of t.layers) if (l.params.kind === 'Motif' && l.id !== 'off') {
        l.enabled = true
        if (l.id === 'one') l.params.props.content = 'new'
      }
  })
  await flush()
  expect(worker.last.sequences!.one!.key).not.toBe(original.one!.key)
  expect(worker.last.sequences!.one!.directory).not.toBe(original.one!.directory)
  expect(worker.last.sequences!.inside).toEqual(original.inside)
  expect(worker.last.sequences!.other).toEqual(original.other)
  app.quit()
})

test('a new editor view assigns a fresh key to the same Motif directory', async () => {
  const { app, workers } = withMotifs()
  app.editorLoaded()
  await flush()
  const first = workers[0].last.sequences!.one!
  app.editorGone()
  app.editorLoaded()
  await flush()
  const next = workers[1].last.sequences!.one!
  expect(next.directory).toBe(first.directory)
  expect(next.key).not.toBe(first.key)
  app.quit()
})

test('a catalog change retries only the matching Motif refusal and a replaced project drops its coverage wait', async () => {
  const { app, requests, events, setDescribe, workers, project, bake: { write, discover } } = withMotifs()
  await discover()
  setDescribe(() => ({ reason: 'untrusted' }))
  app.editorLoaded()
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'refused', reason: { refused: { other: 'Motif layer one untrusted' } } })
  setDescribe(({ grid }) => ({ ...dial, cacheKey: dialKey, grid }))
  const notice = { kind: 'motifsChanged', id: requests[0].id }
  app.textAnswer!(notice)
  await flush()
  const worker = workers[0]
  const absent = { key: worker.last.sequences!.one!.key, layer: 'one', ranges: [{ start: 0, end: 1 }] }
  worker.send({ kind: 'Refused', body: { ...refused, scope: worker.scope(), reason: { refused: { absent } } } })
  app.textAnswer!(notice)
  await flush()
  expect(requests).toHaveLength(2)
  app.workspaceChanging()
  project.project = timeline().p
  app.workspaceOpened()
  await flush()
  for (let i = 0; i < dial.frames; i++) await write(dialKey, i)
  await flush()
  expect(workers[1].stages).toHaveLength(1)
  app.quit()
})

async function refusedMotif() {
  const f = withMotifs()
  await f.bake.discover()
  f.app.editorLoaded()
  await flush()
  const worker = f.workers[0]
  const ranges = [{ start: 0, end: 1 }, { start: 2, end: 3 }]
  const absent = { key: worker.last.sequences!.one!.key, layer: 'one, inside', ranges }
  const reason = { refused: { absent } }
  expect(f.commands).toEqual([])
  worker.send({ kind: 'Refused', body: { ...refused, scope: { ...worker.scope(), session: 0n }, reason } })
  const id = f.requests[0].id
  expect(f.commands).toEqual([{ kind: 'bake', id, cacheKey: dialKey, ranges }])
  const content = { cacheKey: dialKey, hash: hashCacheKey(dialKey), contentFrames: dial.frames,
    capture: { motifId: 'dial', contentHash: 'h', propsJson: '{}', width: dial.width, height: dial.height,
      fpsNum: 30, fpsDen: 1, durationS: 1 } }
  const live = [dialKey, plateKey].map(cacheKey => ({ cacheKey, hash: hashCacheKey(cacheKey) }))
  const demand = { generation: 1, contents: [], live, collect: false, playback: { id, content } }
  return { ...f, worker, demand, id, ranges }
}

test('a shared Motif refusal promotes exactly its holes and coverage restages the same revision unaided', async () => {
  const { app, worker, bake, demand, commands, id, ranges } = await refusedMotif()
  const jobs = vi.spyOn(bake.workspace.jobs, 'reconcile')
  await bake.workspace.reconcile(demand)
  expect(jobs.mock.calls[0][0]).toMatchObject({ contents: [{ ...demand.playback.content, ranges }], promoteKeys: [dialKey] })
  expect(jobs.mock.calls[0][0].retryKeys).toBeUndefined()
  const revision = worker.last.revision
  await vi.runAllTimersAsync()
  expect(bake.capture.persist.mock.calls.map(([address]) => address))
    .toEqual([0, 2].map(frame => ({ frame, hash: hashCacheKey(dialKey) })))
  expect(worker.stages.map(s => s.revision)).toEqual([revision, revision])
  expect(commands).toContainEqual({ kind: 'forget', ids: [id] })
  worker.serve()
  app.quit()
})

test.each(['revision', 'closed view', 'park', 'closed project'])('%s withdraws playback from the next plan even if the page vanishes', async end => {
  const { app, project, worker, bake, demand, commands, id } = await refusedMotif()
  await bake.workspace.reconcile(demand)
  expect(bake.workspace.snapshot().statuses[dialKey]).toMatchObject({ total: 2 })
  if (end === 'revision') project.edit(p => { rootComposition(p).duration_us++ })
  if (end === 'closed view') app.editorGone()
  if (end === 'closed project') app.workspaceChanging()
  if (end === 'park') app.availability('hidden')
  await flush()
  expect(commands).toContainEqual({ kind: 'forget', ids: [id] })
  expect(bake.workspace.snapshot().statuses).toEqual({})
  expect(bake.capture.persist).not.toHaveBeenCalled()
  const stages = worker.stages.length
  await bake.workspace.reconcile(demand)
  await flush()
  expect(bake.workspace.snapshot().statuses).toEqual({})
  expect(bake.capture.persist).not.toHaveBeenCalled()
  expect(worker.stages).toHaveLength(stages)
  app.quit()
})

test.each(['content', 'disk', 'transient'] as const)('a %s bake failure is logged once with the absent runs and leaves Pixi presenting', async code => {
  const { app, worker, bake, demand, log, control, commands, events } = await refusedMotif()
  const failures = () => log.failure.mock.calls.map(([line]) => line).filter(line => line.includes('bakeFailed'))
  bake.capture.persist.mockRejectedValue(new MotifError(code, 'cannot save dial'))
  await bake.workspace.reconcile(demand)
  await flush()
  if (code === 'transient') {
    expect(failures()).toEqual([])
    await vi.runAllTimersAsync()
    expect(bake.capture.persist).toHaveBeenCalledTimes(MOTIF_DEADLINES.bakeFailures)
  }
  await bake.workspace.reconcile(demand)
  expect(failures()).toEqual([expect.stringContaining('absent layer one, inside frames [0, 1), [2, 3)')])
  expect(failures()[0]).toContain('cannot save dial')
  expect(events.at(-1)?.kind).toBe('refused')
  expect(control).toHaveBeenLastCalledWith({ kind: 'clear', reason: 'refused' })
  expect(worker.stages).toHaveLength(1)
  expect(commands.map(c => c.kind)).toEqual(['bake'])
  app.quit()
})

test('a reset withdraws an in-flight bake before the replacement can describe its Motifs', async () => {
  const { app, bake, demand, commands, id } = await refusedMotif()
  let release!: () => void
  const inFlight = new Promise<void>(resolve => { release = resolve })
  bake.capture.persist.mockReturnValue(inFlight)
  await bake.workspace.reconcile(demand)
  await flush()
  const { isCurrent } = bake.capture.persist.mock.calls[0][2]
  expect(isCurrent()).toBe(true)
  app.filesChanged()
  expect(isCurrent()).toBe(false)
  expect(commands).toContainEqual({ kind: 'forget', ids: [id] })
  release()
  await flush()
  app.quit()
})

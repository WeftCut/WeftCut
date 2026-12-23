import { beforeEach, expect, test, vi } from 'vitest'
import { rootComposition } from '../../state/model'
import * as attachment from '../document'
import type { DocumentEvent } from '../document'
import { Script, timeline } from '../document/testing/fixture'
import { accepted, setup } from '../governor/testing/budgets'
import type { Host } from '../worker'
import { ScriptedWorker } from '../worker/testing/launch'
import { capacity, ended, inspection as published, picture, plan, ready, refused, sample } from '../worker/testing/scripted'
import { createPlayback, type Desktop } from '.'
import { installation, inspection, viewer } from './policy'
import { proxyFiles } from './files'
import { followPlayhead } from './playhead'
import { device } from './testing/device'

beforeEach(() => { vi.useFakeTimers() })
const flush = () => vi.advanceTimersByTimeAsync(0)
const poll = () => vi.advanceTimersByTimeAsync(inspection.pollMs)

function fixture(overrides: Partial<Desktop> = {}) {
  const { p } = timeline()
  const project = new Script(p)
  const { options, preview, buffers, limits, settings } = setup()
  const launches: Host[] = []
  const workers: ScriptedWorker[] = []
  const events: DocumentEvent[] = []
  const read = vi.fn(async () => ({ root_id: p.root_id, composition_id: p.root_id, playing: false, t_us: 0 }))
  const log = { line: vi.fn<(s: string) => void>(), diagnostic: vi.fn(), failure: vi.fn() }
  const process = { binary: 'worker', env: {}, guard: vi.fn(), release: vi.fn() }
  const app = createPlayback({
    process, exists: () => true, project: () => project, read, log,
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
  return { app, project, launches, workers, events, read, log, process, preview, buffers, limits, settings }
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

test('only the loaded editor with an admitted project owns a view and a serving poll', async () => {
  let admitted = false
  const f = fixture({ project: () => admitted ? f.project : null })
  const { app, project, read, workers, launches } = f
  app.editorLoaded()
  await flush()
  expect(project.listeners.size).toBe(0)
  admitted = true
  app.workspaceOpened()
  await flush()
  const first = workers[0]
  expect(launches[0]).toMatchObject({ ...f.process, launch: { mode: 'inspection' } })
  expect(read).not.toHaveBeenCalled()
  first.serve()
  await flush()
  expect(first.observe).toHaveBeenCalledWith(sample)
  project.edit(p => { rootComposition(p).width++ })
  await poll()
  expect(read).toHaveBeenCalledOnce()
  first.serve()
  await flush()
  expect(first.observe).toHaveBeenCalledTimes(2)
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
  await poll()
  expect(workers).toHaveLength(2)
  expect(read).toHaveBeenCalledTimes(3)
  app.editorLoaded()
  await flush()
  expect(workers[2].last.view).not.toBe(first.last.view)
  expect(new Set(launches.map(h => h.launch.worker)).size).toBe(launches.length)
  app.workspaceChanging()
  expect(workers[2].shutdown).toHaveBeenCalled()
  expect(project.listeners.size).toBe(0)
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

test('a project replacement without a workspace notification drops the poll and permits a fresh view', async () => {
  const { app, workers, project, read } = fixture()
  app.editorLoaded()
  await flush()
  workers[0].serve()
  await flush()
  project.edit(() => {}, true)
  await poll()
  expect(read).toHaveBeenCalledOnce()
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

test('root playhead changes advance epochs on seeks and mode changes and sequence on continuous motion', async () => {
  const observe = vi.fn(() => true)
  const report = { root_id: 'root', composition_id: 'root', playing: false, t_us: 0 }
  const read = vi.fn(async () => ({ ...report }))
  const stop = followPlayhead('root', read, observe)
  await poll()
  report.t_us = 200_000
  report.composition_id = 'group'
  await poll()
  report.composition_id = 'root'
  report.root_id = 'old'
  await poll()
  expect(observe).toHaveBeenCalledOnce()
  report.root_id = 'root'
  await poll()
  report.playing = true
  await poll()
  report.t_us += inspection.pollMs * 1000
  await poll()
  report.t_us += inspection.pollMs * 1000 + inspection.seekSlopUs + 1
  await poll()
  report.t_us--
  await poll()
  report.playing = false
  await poll()
  expect(observe.mock.calls).toEqual([
    [sample], [{ ...sample, audibleUs: 200_000n, epoch: 2n }],
    [{ ...sample, playing: true, audibleUs: 200_000n, epoch: 3n }],
    [expect.objectContaining({ epoch: 3n, sequence: 2n })],
    [expect.objectContaining({ epoch: 4n, sequence: 1n })],
    [expect.objectContaining({ epoch: 5n, sequence: 1n })],
    [expect.objectContaining({ epoch: 6n, playing: false })],
  ])
  stop()
})

test('the poll rejects negative and unsafe positions and returns its interval on stop', async () => {
  const timers = vi.getTimerCount()
  const observe = vi.fn(() => true)
  const report = { root_id: 'root', composition_id: 'root', playing: false, t_us: -1 }
  const stop = followPlayhead('root', async () => ({ ...report }), observe)
  await flush()
  report.t_us = Number.MAX_SAFE_INTEGER + 1
  await poll()
  report.t_us = 0
  await poll()
  expect(observe.mock.calls).toEqual([[sample]])
  stop()
  expect(vi.getTimerCount()).toBe(timers)
})

test('a late playhead cannot cross detach and a slow read is never stacked', async () => {
  let answer!: () => void
  const read = vi.fn(() => new Promise<Awaited<ReturnType<Desktop['read']>>>(resolve => {
    answer = () => resolve({ root_id: 'root', composition_id: 'root', playing: false, t_us: 1 })
  }))
  const observe = vi.fn(() => true)
  const stop = followPlayhead('root', read, observe)
  await poll()
  stop()
  answer()
  await poll()
  expect(read).toHaveBeenCalledOnce()
  expect(observe).not.toHaveBeenCalled()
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
  const { app, launches, workers, settings, log, preview, events } = fixture()
  settings.preview_gpu_sessions = 2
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

test('the retired launch cannot wake a replacement with its own scene returns', async () => {
  const { app, workers, launches, events, settings } = fixture()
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
  settings.preview_gpu_sessions = 0
  expect(governor.capacity({ ...capacity, scope })).toMatchObject({ reason: 'sessions' })
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'sessions' } } })
  await flush()
  expect(events.at(-1)?.kind).toBe('denied')
})

test.each(['plan', 'decoder'])('a return during a successful %s grant cannot wake a later denial', async phase => {
  const { app, workers, launches, events, buffers, settings } = fixture()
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
  settings.preview_gpu_sessions = loans.length
  expect(governor.capacity({ ...capacity, scope })).toMatchObject({ reason: 'sessions' })
  for (const loan of loans) loan.release()
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'sessions' } } })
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
    major: 1, minor: 0, features: [], mode: launch.mode, transport: launch.transport, limits: launch,
  } })
  event({ kind: 'Failure', reason: { kind: 'boundary' } })
  expect(events.at(-1)?.kind).toBe('failed')
  project.edit(p => { rootComposition(p).width++ })
  await flush()
  expect(events.at(-1)?.kind).toBe('staged')
  expect(launches.at(-1)?.launch.worker).not.toBe(launch.worker)
})

test('the serving line identifies the worker transport and per-source lanes without exposing paths', async () => {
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
    kind: 'serving', revision: String(scope.revision), transport: 'planes',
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
  const transport = 'shared-d3d11'
  shared.send({ kind: 'Planned', body: { ...plan, scope: shared.scope(), transport,
    clips: [{ ...video, decodePath: { lane: 'd3d11va' } }] } })
  shared.send({ kind: 'Ready', body: { ...ready, scope: shared.scope(), transport } })
  expect(report()).toMatchObject({
    kind: 'serving', transport, sources: [{ mediaId: 'video', decodePath: { lane: 'd3d11va' } }],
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
  const f = fixture({ viewer: { ...device(), shared: true, send, texture: vi.fn() } })
  async function load() {
    f.app.editorLoaded()
    await flush()
    const host = f.launches.at(-1)!
    const worker = f.workers.at(-1)!
    expect(host.launch.transport).toBe('planes')
    const scope = worker.scope()
    const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
    if (grant.outputs.kind !== 'bytes') throw Error('missing storage')
    const { views } = grant.outputs
    worker.serve()
    await flush()
    function publish(output = 0, epoch = sample.epoch) {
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

test('the viewer launch reserves queue space for every outstanding return', async () => {
  const { load, launches } = planesHost()
  const { unload } = await load()
  const { queue, launch } = launches[0]
  expect(queue).toEqual(viewer.queue)
  expect(queue.records).toBeGreaterThanOrEqual(inspection.queue.records + launch.pictures)
  unload()
})

test('a rejected seek leaves delivery on the last accepted epoch', async () => {
  const { load, project, read, pictures } = planesHost()
  const { worker, publish, unload } = await load()
  const root = project.project.root_id
  read.mockResolvedValue({ root_id: root, composition_id: root, playing: false, t_us: 100 })
  worker.observe.mockReturnValueOnce(false)
  await poll()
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
  expect(send.mock.calls.map(([m]) => m.kind)).toEqual(['open', 'picture'])
  send.mockClear()
  app.editorLoaded()
  expect(send).not.toHaveBeenCalled()
  expect(release).not.toHaveBeenCalled()
  unload()
})

test('GPU loss leaves a planes view and its outstanding loan intact', async () => {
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
  const { app, launches, workers, project, read } = fixture({
    viewer: { shared: false, gpu: null, luid: null, send, texture: vi.fn() },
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
  read.mockResolvedValue({ root_id: project.project.root_id, composition_id: project.project.root_id, playing: false, t_us: 100 })
  await poll()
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
    const { app, workers, launches, read, project, events } = fixture({
      viewer: { shared: false, gpu: null, luid: null, send, texture: vi.fn() },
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

    const root = project.project.root_id
    read.mockResolvedValue({ root_id: root, composition_id: root, playing: false, t_us: 100 })
    await poll()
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
      else worker.send({ kind: 'Refused', body: {
        ...refused, scope: worker.scope(), reason: outcome === 'denied' ? { admissionDenied: 'bytes' } : refused.reason,
      } })
      expect(events.at(-1)?.kind).toBe(outcome)
    }
    expect(send.mock.calls).toEqual([[{ kind: 'clear', through: held.picture.id }]])
    if (outcome === 'refused' || outcome === 'denied') expect(release).not.toHaveBeenCalled()
    app.acknowledge!(held.picture.id)
    expect(release).toHaveBeenCalledOnce()
    app.quit()
    grant.fixed.release()
    grant.outputs.lease.release()
  })

test('GPU loss replaces the shared view and its pools without reopening the project', async () => {
  const { gpu, pools, luid } = device()
  const texture = vi.fn<NonNullable<Desktop['viewer']>['texture']>(async () => {})
  const { app, workers, project, launches } = fixture({
    resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
    viewer: { shared: true, gpu, luid, send: vi.fn(), texture },
  })
  const transport = 'shared-d3d11'
  async function serve(index: number) {
    const worker = workers[index]
    const scope = worker.scope()
    expect(launches[index].launch).toMatchObject({ mode: 'viewer', transport })
    expect(worker.last.requireHardware).toBe(true)
    const grant = accepted(launches[index].governor.plan({ ...plan, scope, transport, requireHardware: true }, new Map()))
    worker.send({ kind: 'Ready', body: { ...ready, scope, transport, outputCount: viewer.outputCount } })
    await flush()
    const release = vi.fn()
    worker.send({ kind: 'Picture', body: {
      ...picture, scope, payloadKind: 'shared', publication: { ...picture.publication, epoch: sample.epoch },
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

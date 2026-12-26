import { beforeEach, expect, test, vi } from 'vitest'
import { classKeyOf, type HwLaneResolution } from '../../decode-capability'
import { rootComposition as root, type MediaItem, type Project } from '../../state/model'
import { motifLayerParams } from '../../state/mutations/motif'
import { setup as budgets } from '../governor/testing/budgets'
import type { Body } from '../wire'
import type { Spec } from '../worker'
import { capacity, Child, Clock, denial, ended, inspection, invalid, launch, park, picture, plan, ready, refused, retired, rig, sample, spec } from '../worker/testing/scripted'
import { ScriptedWorker } from '../worker/testing/launch'
import { Preparation } from './prepare'
import { projectPicture, version } from './project'
import { random, Script, stagedVideos, timeline } from './testing/fixture'
import { createDocument, type DocumentEvent, type DocumentHost, type FileFacts } from '.'

beforeEach(() => { vi.useFakeTimers() })

const proxy = '/home/u/quick.mp4'
const facts: FileFacts = {
  file_size: 23, file_mtime: 42,
  metadata: { duration_us: 2_000_000, video: { width: 1280, height: 720, codec: 'hevc', pix_fmt: 'yuv420p', color_matrix: 'bt709' } },
}
function prefer(p: Project, id: string) {
  p.media_pool[id].decode_route = { route: 'proxied', quick_proxy: proxy, full_proxy: '/home/u/full.mp4' }
  p.settings.prefer_proxies = true
}
function lane(lane: HwLaneResolution['lane'], device: string | null = null): HwLaneResolution {
  return { ok: true, lane, device, reason: null }
}
function pool(stage: Spec) {
  return stage.project.media_pool as Record<string, { version: string, decode_path: { lane: string, device?: string } }>
}
function setup(options: Partial<DocumentHost> = {}) {
  const fixture = timeline()
  const script = new Script(fixture.p)
  const workers: ScriptedWorker[] = []
  const clock = new Clock()
  const events: DocumentEvent[] = []
  const host: DocumentHost = {
    mode: 'viewer', delivery: 'bytes', requireHardware: false, policy: spec.policy,
    hardwareLimits: () => ({ sessions: 0, area: 0 }),
    defer(run) { clock.after(0n, run) },
    stat: async () => ({ size: facts.file_size, mtimeSecs: facts.file_mtime }),
    probe: async () => facts, resolve: async () => lane(null),
    launch(config, send) {
      const worker = new ScriptedWorker(config, send)
      workers.push(worker)
      return worker
    },
    ...options, event(e) { events.push(e); options.event?.(e) },
  }
  const doc = createDocument(host)
  function start() { clock.tick(0n) }
  async function flush() { start(); await vi.runAllTimersAsync() }
  doc.attach(script)
  return { ...fixture, host, doc, events, workers, script, start, flush, stages: () => workers.flatMap(w => w.stages) }
}

test('generated edits stage exactly changes to the visible graph', async () => {
  const { first, other, still, audio, groupId, script, flush, stages } = setup()
  const pick = random(73)
  const ref = (p: Project) => root(p).tracks.flatMap(t => t.layers).find(l => l.params.kind === 'CompositionRef')!
  const clip = (p: Project) => root(p).tracks[0].layers[0]
  const edits: ((p: Project) => void)[] = [
    p => { const v = ref(p).params; if (v.kind === 'CompositionRef') v.preserve_pitch = !!pick(2) },
    p => { root(p).label = String(pick(500)) },
    p => { clip(p).label = String(pick(500)) },
    p => { root(p).tracks.find(t => t.id === audio)!.enabled = !!pick(2) },
    p => { p.settings.preview_width++ },
    p => { p.media_pool[first].metadata.audio = { channels: pick(3) } },
    p => { p.media_pool[other].file_mtime++ },
    p => { p.media_pool[still].file_size++ },
    p => { p.compositions[groupId].width++ },
    p => { ref(p).enabled = !ref(p).enabled },
    p => { clip(p).enabled = !!pick(2) },
    p => { const v = clip(p).params; if (v.kind === 'VideoClip') v.flip_h = !!pick(2) },
    p => { root(p).transitions[0].kind = { kind: 'Slide', direction: pick(2) ? 'up' : 'down' } },
    p => { root(p).tracks[1].layers[0].locked = !!pick(2) },
    p => { root(p).tracks[1].enabled = !!pick(2) },
    p => { p.media_pool[first].file_size++ },
  ]
  function visible(p: Project) {
    const c = clip(p)
    return [
      c.enabled ? [c.params, p.media_pool[first].file_size, root(p).transitions[0].kind] : null,
      p.media_pool[still].file_size, root(p).tracks[1].enabled,
      ref(p).enabled ? [p.compositions[groupId].width, p.media_pool[other].file_mtime] : null,
    ]
  }
  await flush()
  const initial = stages()[0]
  expect(initial.project).toMatchObject({ compositions: { [script.project.root_id]: {
    tracks: [{ layers: [{ id: clip(script.project).id }, { params: { kind: 'ImageOverlay' } }] },
      { layers: [{ params: { kind: 'CompositionRef' } }] }],
    transitions: [{ kind: { kind: 'Crossfade' } }],
  } } })
  expect(Object.keys(initial.paths).sort()).toEqual([first, other, still].sort())
  for (let step = 0; step < 200; step++) {
    const before = visible(script.project)
    const last = stages().at(-1)!
    const count = stages().length
    script.edit(edits[pick(edits.length)])
    await flush()
    const changed = JSON.stringify(before) !== JSON.stringify(visible(script.project))
    expect(stages().length - count, 'edit ' + step).toBe(Number(changed))
    if (changed) expect(stages().at(-1)!.project).not.toEqual(last.project)
  }
})

test('a depth edit changes both the resolved class and the staged source declaration', async () => {
  const resolve = vi.fn(async () => lane('d3d11va'))
  const { first, flush, script, stages } = setup({ delivery: 'shared-d3d11', resolve })
  const tags = { codec: 'hevc', color_transfer: 'bt2020-10', color_primaries: 'bt2020', color_matrix: 'bt2020nc', color_range: 'pc' }
  script.edit(p => Object.assign(p.media_pool[first].metadata.video!, tags))
  await flush()
  script.edit(p => { p.media_pool[first].metadata.video!.pix_fmt = 'yuv420p10le' })
  await flush()
  expect(resolve).toHaveBeenCalledWith({
    path: script.project.media_pool[first].path_abs, classKey: classKeyOf('hevc', 'yuv420p10le', 320, 240),
  }, expect.any(AbortSignal))
  expect(pool(stages()[1])[first]).toMatchObject({
    metadata: { video: { ...tags, pix_fmt: 'yuv420p10le' } }, decode_path: { lane: 'd3d11va' },
  })
})

test('the worker gets the HDR tags and depth of the selected file', async () => {
  const tags = { color_matrix: 'bt2020nc', color_primaries: 'bt2020', color_range: 'tv' }
  const original = { ...tags, color_transfer: 'arib-std-b67', pix_fmt: 'yuv420p10le' }
  const quick = { ...tags, color_transfer: 'smpte2084', pix_fmt: 'yuv420p' }
  const file = structuredClone(facts)
  Object.assign(file.metadata.video!, quick)
  const { script, first, flush, stages } = setup({ probe: async () => file })
  script.edit(p => Object.assign(p.media_pool[first].metadata.video!, original))
  await flush()
  expect(pool(stages()[0])[first]).toMatchObject({ metadata: { video: original } })
  script.edit(p => prefer(p, first))
  await flush()
  expect(pool(stages()[1])[first]).toMatchObject({ metadata: { video: quick } })
})

test('proxy selection uses the selected file, original extent and versioned probe cache', async () => {
  const file = structuredClone(facts)
  const probe = vi.fn(async () => structuredClone(file))
  const resolve = vi.fn(async () => lane('vaapi', '/dev/dri/renderD128'))
  const { script, flush, first, still, stages } = setup({
    probe, resolve, stat: async () => ({ size: file.file_size, mtimeSecs: file.file_mtime }),
  })
  script.edit(p => {
    prefer(p, first)
    p.settings.proxy_overrides[first] = false
    p.media_pool[still].metadata.container_format = 'apng'
  })
  await flush()
  expect(stages()[0].paths[first]).toBe(script.project.media_pool[first].path_abs)
  expect(pool(stages()[0])[still]).toMatchObject({ animated: true })
  script.edit(p => { delete p.settings.proxy_overrides[first] })
  await flush()
  expect(stages()[1].paths[first]).toBe(proxy)
  expect(pool(stages()[1])[first]).toMatchObject({
    preview_extent: { width: 320, height: 240 }, version: '23:42', metadata: facts.metadata,
    decode_path: { lane: 'vaapi', device: '/dev/dri/renderD128' },
  })
  expect(resolve).toHaveBeenCalledWith({ path: proxy, classKey: classKeyOf('hevc', 'yuv420p', 1280, 720) }, expect.any(AbortSignal))
  script.edit(p => { root(p).width++ })
  await flush()
  expect(probe).toHaveBeenCalledTimes(1)
  file.file_mtime++
  script.edit(p => { root(p).width++ })
  await flush()
  expect(pool(stages().at(-1)!)[first].version).toBe('23:43')
  expect(probe).toHaveBeenCalledTimes(2)
  script.edit(p => { p.media_pool[first].decode_route = { route: 'proxied', quick_proxy: null, full_proxy: '/home/u/full.mp4' } })
  await flush()
  expect(stages().at(-1)!.paths[first]).toBe(script.project.media_pool[first].path_abs)
})

test('missing or malformed classes skip resolution and transient answers never stick', async () => {
  let answer = lane('nvdec')
  const resolve = vi.fn(async () => answer)
  const { script, first, other, flush, stages } = setup({ resolve })
  script.edit(p => {
    delete p.media_pool[first].metadata.video!.codec
    p.media_pool[other].metadata.video!.pix_fmt = ''
  })
  await flush()
  expect(resolve).not.toHaveBeenCalled()
  for (answer of [{ ...lane('nvdec'), ok: false }, lane('vaapi'), lane(null), lane('videotoolbox'), lane('d3d11va')]) {
    script.edit(p => { p.media_pool[first].metadata.video!.codec = 'h264'; root(p).height++ })
    await flush()
    expect(pool(stages().at(-1)!)[first].decode_path).toEqual({ lane: answer.lane === 'videotoolbox' ? 'videotoolbox' : 'sw' })
  }
})

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('abandoned preparation stops at each await and cannot populate the proxy cache', async () => {
  const slow = pending<FileFacts>()
  const late = pending<HwLaneResolution>()
  const probe = vi.fn(async (_path: string, _signal: AbortSignal) => facts).mockImplementationOnce(() => slow.promise)
  const resolve = vi.fn((_request: { path: string }, _signal: AbortSignal) => late.promise)
  const { script, first, flush, stages, doc, workers, start } = setup({ probe, resolve })
  script.edit(p => prefer(p, first))
  await flush()
  expect(workers).toEqual([])
  script.edit(p => { root(p).width++ })
  start()
  expect(probe.mock.calls[0][1].aborted).toBe(true)
  await flush()
  slow.resolve({ ...facts, file_size: facts.file_size + 1 })
  await flush()
  expect(probe).toHaveBeenCalledTimes(2)
  const abandoned = probe.mock.calls[0][1]
  expect(resolve.mock.calls.filter(([request, signal]) => request.path === proxy && signal === abandoned)).toEqual([])
  const resolving = probe.mock.calls[1][1]
  expect(resolve.mock.calls.some(([request, signal]) => request.path === proxy && signal === resolving)).toBe(true)
  script.edit(p => { root(p).width++ })
  resolve.mockImplementation(() => Promise.resolve(lane('nvdec')))
  start()
  expect(resolving.aborted).toBe(true)
  await flush()
  expect(probe).toHaveBeenCalledTimes(2)
  expect(stages()).toHaveLength(1)
  expect(pool(stages()[0])[first].decode_path.lane).toBe('nvdec')
  const calls = resolve.mock.calls.length
  late.resolve(lane(null))
  await flush()
  expect(resolve).toHaveBeenCalledTimes(calls)
  doc.detach()
})

test.for([3, 70, 517, 989])('only the latest edit can serve or publish under schedule seed %i', async seed => {
  const pick = random(seed)
  const waiting: ((fail: boolean) => void)[] = []
  function delay<T>(value: T) {
    const d = pending<T>()
    waiting.push(fail => fail ? d.reject(Error('lost')) : d.resolve(value))
    return d.promise
  }
  const { script, first, workers, events, flush, stages, doc } = setup({
    probe: () => delay(facts), resolve: () => delay(lane('nvdec')),
  })
  const width = () => root(script.project).width
  const edit = () => script.edit(p => { root(p).width++; prefer(p, first) })
  const current = (s: Spec) => (s.project.compositions as Record<string, { width: number }>)[script.project.root_id].width === width()
  let releases = 0
  let publications = 0
  let deaths = 0
  let stale = 0
  for (let step = 0; step < 300; step++) {
    const before = events.length
    const count = stages().length
    const w = workers.at(-1)
    const action = pick(10)
    if (action < 2 || !step) edit()
    else if (waiting.length && action < 7) waiting.splice(pick(waiting.length), 1)[0](pick(8) === 0)
    else if (w?.last) {
      if (action === 9) {
        w.send({ kind: 'Failure', reason: { kind: 'boundary' } })
        deaths++
      } else {
        const s = w.stages[pick(w.stages.length)]
        if (!current(s)) stale++
        w.serve(s)
        w.send({ kind: 'Picture', body: { ...picture, scope: w.scope(s) }, release() { releases++ } })
        publications++
      }
    }
    await flush()
    for (const s of stages().slice(count)) expect(current(s), 'stage at ' + step).toBe(true)
    for (const e of events.slice(before)) {
      if (e.kind !== 'serving' && e.kind !== 'Picture') continue
      const scope = e.kind === 'serving' ? e.scope : e.body.scope
      expect(current(stages().find(s => s.revision === scope.revision)!), 'delivery at ' + step).toBe(true)
      expect(w).toBe(workers.at(-1))
      if (e.kind === 'Picture') e.release()
    }
    expect(releases).toBe(publications)
    if (doc.observe(sample)) expect(current(workers.at(-1)!.last)).toBe(true)
  }
  expect(stale).toBeGreaterThan(0)
  expect(deaths).toBeGreaterThan(0)
  edit()
  while (waiting.length) waiting.shift()!(true)
  await flush()
  while (waiting.length) { waiting.shift()!(false); await flush() }
  expect(current(stages().at(-1)!)).toBe(true)

  const worker = workers.at(-1)!
  const obsolete = worker.last
  edit()
  await flush()
  while (waiting.length) { waiting.shift()!(false); await flush() }
  expect(current(worker.last)).toBe(true)
  const count = events.length
  worker.serve(obsolete)
  expect(events).toHaveLength(count)
})

test('only a named hardware failure retries and the ban follows path, version and device', async () => {
  let device = '/dev/dri/renderD128'
  const resolve = vi.fn(async () => lane('vaapi', device))
  const { script, first, other, workers, flush, stages, doc } = setup({ resolve })
  await flush()
  const w = workers[0]
  const source = { path: w.last.paths[first], version: pool(w.last)[first].version, decodePath: pool(w.last)[first].decode_path,
    phase: 'open', kind: 'decode', message: 'device failed' } as const
  const body: Body<'Ended'> = { ...ended, scope: w.scope(), reason: { source: {
    ...source, decodePath: { lane: 'vaapi', device },
  } } }
  w.serve()
  resolve.mockClear()
  w.send({ kind: 'Ended', body })
  w.send({ kind: 'Failure', reason: { kind: 'boundary' } })
  await flush()
  expect(resolve).not.toHaveBeenCalled()
  expect(stages()).toHaveLength(2)
  expect(stages()[1].revision).toBe(w.last.revision)
  expect(pool(stages()[1])[first].decode_path.lane).toBe('sw')
  expect(pool(stages()[1])[other].decode_path.lane).toBe('vaapi')
  const retry = workers.at(-1)!
  retry.send({ kind: 'Ended', body: { ...body, scope: retry.scope(), reason: { source: { ...source, decodePath: { lane: 'sw' } } } } })
  doc.capacityChanged()
  await flush()
  expect(stages()).toHaveLength(2)
  for (const [change, expected] of [
    [() => { device += '1' }, 'vaapi'],
    [() => { device = device.slice(0, -1) }, 'sw'],
    [(m: MediaItem) => { m.file_size++ }, 'vaapi'],
  ] as const) {
    script.edit(p => { change(p.media_pool[first]); root(p).width++ })
    await flush()
    expect(pool(stages().at(-1)!)[first].decode_path.lane).toBe(expected)
  }
})

test('capacity signals only retry a denial once and rejection survives exit until reset', async () => {
  const hardwareLimits = vi.fn()
  const { workers, doc, events, flush, script, stages } = setup({ hardwareLimits })
  await flush()
  doc.capacityChanged()
  const w = workers[0]
  const reason = { admissionDenied: 'bytes' } as const
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason } })
  w.send({ kind: 'Ended', body: { ...ended, scope: w.scope(), reason } })
  w.send({ kind: 'Exit', exit: { kind: 'lost', code: 3 } })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'denied', reason })
  expect(stages()).toHaveLength(1)
  doc.capacityChanged()
  doc.capacityChanged()
  await flush()
  expect(stages()).toHaveLength(2)
  expect(hardwareLimits).not.toHaveBeenCalled()
  const retry = workers.at(-1)!
  retry.send({ kind: 'Invalid', body: { ...invalid, scope: retry.scope() } })
  retry.send({ kind: 'Exit', exit: { kind: 'lost', code: 3 } })
  script.edit(p => { p.metadata.name = 'new' })
  doc.capacityChanged()
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'failed' })
  expect(stages()).toHaveLength(2)
  doc.reset()
  await flush()
  expect(stages()).toHaveLength(3)
})

test('a D3D11VA failure replaces only that source on the same shared worker', async () => {
  const resolve = vi.fn(async () => lane('d3d11va'))
  const { workers, events, flush, script, first, other } = setup({ delivery: 'shared-d3d11', resolve })
  await flush()
  const w = workers[0]
  w.serve()
  const scope = w.scope()
  const source = { path: w.last.paths[first], version: pool(w.last)[first].version, decodePath: { lane: 'd3d11va' },
    phase: 'open', kind: 'decode', message: 'device failed' } as const
  resolve.mockClear()
  w.send({ kind: 'SourceFailed', body: { scope, source } })
  await flush()
  expect(resolve).not.toHaveBeenCalled()
  expect(workers).toHaveLength(1)
  expect(w.last.revision).toBe(scope.revision)
  expect(pool(w.last)[first].decode_path.lane).toBe('sw')
  expect(pool(w.last)[other].decode_path.lane).toBe('d3d11va')
  w.send({ kind: 'Ended', body: { ...ended, scope, reason: 'replaced' } })
  w.serve()
  expect(events.at(-1)?.kind).toBe('serving')
  script.edit(p => { root(p).width++ })
  await flush()
  expect(pool(w.last)[first].decode_path.lane).toBe('sw')
  expect(pool(w.last)[other].decode_path.lane).toBe('d3d11va')
  w.serve()
  w.send({ kind: 'SourceFailed', body: { scope: w.scope(), source } })
  await flush()
  expect(w.stages).toHaveLength(3)
  expect(events.at(-1)).toMatchObject({ kind: 'failed', cause: Error(source.message) })
  expect(w.park).toHaveBeenCalledOnce()
})

test('a software failure parks the suspended scene without retrying', async () => {
  const { workers, events, flush, first } = setup({ delivery: 'shared-d3d11' })
  await flush()
  const w = workers[0]
  w.serve()
  const source = { path: w.last.paths[first], version: pool(w.last)[first].version, decodePath: { lane: 'sw' },
    phase: 'receive', kind: 'decode', message: 'bad frame' } as const
  w.send({ kind: 'SourceFailed', body: { scope: w.scope(), source } })
  await flush()
  expect(w.stages).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({ kind: 'failed', cause: Error(source.message) })
  expect(w.park).toHaveBeenCalledOnce()
})

test('software alone still needs the hardware compositor for shared delivery', async () => {
  const { workers, flush, first, other } = setup({ delivery: 'shared-d3d11' })
  await flush()
  const w = workers[0]
  expect(w.config.delivery).toBe('shared-d3d11')
  expect(w.last.requireHardware).toBe(true)
  for (const id of [first, other]) expect(pool(w.last)[id].decode_path.lane).toBe('sw')
})

test('mixed lanes keep shared delivery and suppress stale observations and deliveries', async () => {
  let mixed = false
  const { workers, doc, events, flush, script, first, other } = setup({
    delivery: 'shared-d3d11', resolve: async ({ path }) => lane(mixed && path.endsWith('mkv') ? 'nvdec' : 'd3d11va'),
  })
  await flush()
  const w = workers[0]
  expect(w.config.delivery).toBe('shared-d3d11')
  expect(w.last.requireHardware).toBe(true)
  expect(doc.observe(sample)).toBe(false)
  w.serve()
  const publication = { kind: 'Inspection', body: { ...inspection, scope: w.scope() } } as const
  w.send(publication)
  expect(events.at(-1)).toBe(publication)
  expect(doc.observe(sample)).toBe(true)
  mixed = true
  script.edit(p => { root(p).width++ })
  expect(doc.observe(sample)).toBe(false)
  await flush()
  expect(w.shutdown).not.toHaveBeenCalled()
  expect(workers).toHaveLength(1)
  expect(w.config.delivery).toBe('shared-d3d11')
  expect(pool(w.last)[first].decode_path.lane).toBe('d3d11va')
  expect(pool(w.last)[other].decode_path.lane).toBe('nvdec')
  const count = events.length
  w.send(publication)
  w.serve(w.stages[0])
  expect(events).toHaveLength(count)
  w.serve()
  expect(doc.observe(sample)).toBe(true)
  expect(w.observe).toHaveBeenLastCalledWith(sample)
})

test('detach stops delivery synchronously, drops crossing pictures and returns every loan', async () => {
  let r!: ReturnType<typeof rig>
  const { script, doc, events, flush } = setup({
    launch(_, send) { r = rig({ event: send }); return r.app },
  })
  await flush()
  r.hello()
  const { view, revision } = r.child.of('Stage')[0].body
  const scope = { view, revision, session: 1n }
  r.child.send('Planned', { ...plan, scope })
  r.child.send('Ready', { ...ready, scope })
  r.child.send('Capacity', { ...capacity, scope })
  expect(events.at(-1)).toMatchObject({ kind: 'serving', scope })
  expect(r.bank.loans.some(l => l.kind === 'credit')).toBe(true)
  script.edit(p => { root(p).width++ })
  doc.detach()
  const count = events.length
  expect(r.child.of('Shutdown')).toHaveLength(1)
  r.child.send('Picture', { ...picture, scope })
  expect(r.pictures()).toHaveLength(1)
  r.child.exit()
  r.bank.check()
  script.edit(p => { root(p).width++ })
  await flush()
  expect(events).toHaveLength(count)
  expect(script.listeners.size).toBe(0)
  expect(r.child.of('Stage')).toHaveLength(1)
})

test('replacement abandons outstanding work and reattach allocates an independent view', async () => {
  const slow = pending<FileFacts>()
  const { first, doc, events, script, flush, stages } = setup({ probe: () => slow.promise })
  script.edit(p => prefer(p, first))
  await flush()
  const initial = events[0]
  script.edit(p => { p.settings.prefer_proxies = false }, true)
  const count = events.length
  slow.resolve(facts)
  await flush()
  expect(events).toHaveLength(count)
  expect(stages()).toEqual([])
  doc.attach(script)
  await flush()
  expect(stages()).toHaveLength(1)
  expect(initial).toMatchObject({ kind: 'preparing' })
  expect(stages()[0].view).not.toBe('view' in initial ? initial.view : undefined)
})

test('a synchronous spawn failure is terminal and its complete archive reaches the host', async () => {
  let r!: ReturnType<typeof rig>
  const launch = vi.fn<DocumentHost['launch']>((_, send) => {
    r = rig({ spawn() { throw Error('missing') }, event: send })
    return r.app
  })
  const { flush, events, doc } = setup({ launch })
  await flush()
  doc.capacityChanged()
  await flush()
  expect(launch).toHaveBeenCalledOnce()
  expect(events.map(e => e.kind)).toEqual(['preparing', 'failed', 'Settled'])
  expect(events.at(-1)).toMatchObject({ archive: r.archive() })
})

test('death while the next stage awaits a park receipt belongs to the previous revision', async () => {
  const runs: ReturnType<typeof rig>[] = []
  const { script, events, flush } = setup({
    launch(_, send) { const r = rig({ event: send }); runs.push(r); return r.app },
  })
  await flush()
  const old = runs[0]
  old.hello()
  const before = old.child.of('Stage')[0].body
  script.edit(p => { root(p).height++ })
  await flush()
  expect(old.child.of('Park')).toHaveLength(1)
  expect(old.child.of('Stage')).toHaveLength(1)
  old.child.exit()
  await flush()
  expect(runs).toHaveLength(2)
  runs[1].hello()
  expect(runs[1].child.of('Stage')[0].body.revision).toBeGreaterThan(before.revision)
  expect(events.filter(e => e.kind === 'failed')).toEqual([])
  runs[1].child.exit()
  await flush()
  expect(runs).toHaveLength(2)
})

test('a coalesced undo keeps the live stage, while a failed probe only retries on material change', async () => {
  const probe = vi.fn(async () => { throw Error('missing') })
  const { workers, script, events, stages, flush, first } = setup({ probe })
  await flush()
  workers[0].serve()
  script.edit(p => { root(p).width++ })
  script.edit(p => { root(p).width-- })
  await flush()
  expect(stages()).toHaveLength(1)
  script.edit(p => prefer(p, first))
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'failed' })
  expect(workers[0].park).toHaveBeenCalledOnce()
  script.edit(p => { root(p).label = 'name' })
  await flush()
  expect(probe).toHaveBeenCalledOnce()
  script.edit(p => { root(p).width++ })
  await flush()
  expect(probe).toHaveBeenCalledTimes(2)
})

test('detach from a preparing event prevents even the first launch', async () => {
  const resolve = vi.fn(async () => lane(null))
  const { workers, doc, flush, events } = setup({
    resolve, event(e) { if (e.kind === 'preparing') doc.detach() },
  })
  await flush()
  expect(events.map(e => e.kind)).toEqual(['preparing'])
  expect(resolve).not.toHaveBeenCalled()
  expect(workers).toEqual([])
})

test('a late end during a coalesced undo cannot resurrect a dead scope', async () => {
  const { workers, script, flush, doc } = setup()
  await flush()
  const w = workers[0]
  w.serve()
  script.edit(p => { root(p).width++ })
  w.send({ kind: 'Ended', body: { ...ended, scope: w.scope() } })
  script.edit(p => { root(p).width-- })
  await flush()
  expect(doc.observe(sample)).toBe(false)
  expect(w.stages).toHaveLength(2)
})

test('a burst of commits visits layers only once, outside the commit', async () => {
  const { script, flush, stages } = setup()
  await flush()
  const reads: number[] = []
  for (const width of [324, 328, 332]) {
    const next = structuredClone(script.project)
    root(next).width = width
    const track = root(next).tracks[0]
    const layers = track.layers
    Object.defineProperty(track, 'layers', { get() { reads.push(width); return layers } })
    for (const notify of script.listeners) notify({ new_snapshot: next })
  }
  expect(reads).toEqual([])
  await flush()
  expect(reads).toEqual([332])
  expect(stages().at(-1)!.project.compositions).toMatchObject({ [script.project.root_id]: { width: 332 } })
})

test('an immaterial commit cannot swallow a crossing Ready or completed preparation', async () => {
  const { script, start, workers, events, flush } = setup()
  start()
  script.edit(p => { p.metadata.name = 'renamed' })
  await vi.runAllTimersAsync()
  await flush()
  expect(workers).toHaveLength(1)
  script.edit(p => { root(p).label = 'title' })
  workers[0].serve()
  await flush()
  expect(events.map(e => e.kind)).toEqual(['preparing', 'staged', 'serving'])
})

test('independent proxy probes and resolvers overlap and share each file version once', async () => {
  const inputs = [proxy, '/home/u/second.mp4']
  const firstProbe = pending<FileFacts>()
  const secondProbe = pending<FileFacts>()
  const answer = pending<HwLaneResolution>()
  const probe = vi.fn((path: string) => path === proxy ? firstProbe.promise : secondProbe.promise)
  const resolve = vi.fn((_request: { path: string }) => answer.promise)
  const { script, first, other, hidden, stages, flush } = setup({ probe, resolve })
  script.edit(p => {
    root(p).tracks[1].enabled = true
    prefer(p, first)
    prefer(p, hidden)
    p.media_pool[other].decode_route = { route: 'direct-export', quick_proxy: inputs[1] }
  })
  await flush()
  expect(probe.mock.calls.map(([path]) => path).sort()).toEqual(inputs)
  secondProbe.resolve(facts)
  await flush()
  expect(resolve.mock.calls.map(([{ path }]) => path)).toEqual([inputs[1]])
  firstProbe.resolve(facts)
  await flush()
  expect(resolve.mock.calls.map(([{ path }]) => path).sort()).toEqual(inputs)
  expect(stages()).toEqual([])
  answer.resolve(lane('nvdec'))
  await flush()
  for (const id of [first, hidden, other]) expect(pool(stages()[0])[id].decode_path).toEqual({ lane: 'nvdec' })
})

test('the planes compositor follows the host hardware policy independently of decode', async () => {
  for (const requireHardware of [true, false]) {
    const { flush, stages } = setup({ requireHardware })
    await flush()
    expect(stages()[0]).toMatchObject({ output: 'rgba8', requireHardware })
  }
})

function supervised(deny = false) {
  const runs: ReturnType<typeof rig>[] = []
  const fixture = setup({
    launch(_, send) {
      const governor = deny ? { plan: () => denial, capacity: () => denial } : undefined
      const r = rig({ event: send, ...(governor && { governor }) })
      runs.push(r)
      r.hello()
      return r.app
    },
    resolve: async () => lane('nvdec'),
  })
  return { ...fixture, runs }
}

test('consecutive refused edits keep a single supervisor and process', async () => {
  const { runs, script, flush, events } = supervised()
  const widths = [324, 328, 332, 336]
  for (const width of widths) {
    script.edit(p => { root(p).width = width; root(p).color_space = 'SRgb' })
    await flush()
    expect(runs).toHaveLength(1)
    const { child } = runs[0]
    const { view, revision, command } = child.of('Stage').at(-1)!.body
    child.send('Refused', { ...refused, command, scope: { view, revision, session: 0n }, previousSceneUsable: false })
    expect(events.at(-1)).toMatchObject({ kind: 'refused', revision })
    expect(child.of('Shutdown')).toEqual([])
  }
  expect(runs[0].failures()).toEqual([])
  expect(events.filter(e => e.kind === 'refused')).toHaveLength(widths.length)
})

test('the local denial reaches the host and a retry can cross Ended on the same worker', async () => {
  const { runs, events, flush, doc } = supervised(true)
  await flush()
  const { child } = runs[0]
  const { view, revision } = child.of('Stage')[0].body
  const scope = { view, revision, session: 1n }
  const reason = { admissionDenied: denial.reason }
  child.send('Planned', { ...plan, scope })
  child.send('Refused', { ...refused, scope, previousSceneUsable: false, reason })
  expect(events.at(-1)).toMatchObject({ kind: 'denied', reason, planDenial: denial })
  doc.capacityChanged()
  await flush()
  expect(runs).toHaveLength(1)
  child.send('Ended', { ...ended, scope, reason })
  expect(runs[0].failures()).toEqual([])
  expect(child.of('Stage').map(h => h.body.revision)).toEqual([revision, revision])
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision })
  expect(events.filter(e => e.kind === 'denied')).toHaveLength(1)
})

test('a failed hardware source retries in software on its existing byte delivery process', async () => {
  const { runs, first, flush, events } = supervised()
  await flush()
  const { child, bank } = runs[0]
  const { view, revision, paths, project } = child.of('Stage')[0].body
  const scope = { view, revision, session: 1n }
  const version = (project.media_pool as Record<string, { version: string }>)[first].version
  child.send('Planned', { ...plan, scope })
  child.send('Ready', { ...ready, scope })
  child.send('Ended', { ...ended, scope, reason: { source: {
    path: paths[first], version, decodePath: { lane: 'nvdec' }, phase: 'open', kind: 'decode', message: 'lost',
  } } })
  await flush()
  expect(runs).toHaveLength(1)
  expect(runs[0].failures()).toEqual([])
  expect(child.of('Stage').map(h => h.body.revision)).toEqual([revision, revision])
  expect(child.of('Stage')[1].body.project.media_pool).toMatchObject({ [first]: { decode_path: { lane: 'sw' } } })
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision })
  bank.check()
})

test.for([{ host: 'producer closed' }, { host: 'worker submitted overlapping candidates' }, 'identityExhausted'] as const)(
  'a finished producer gets one replacement for the same stage, then fails on %j', async reason => {
    const { runs, events, flush } = supervised()
    await flush()
    const original = runs[0].child.of('Stage')[0].body
    const { view, revision } = original
    const body = { ...refused, command: original.command, scope: { view, revision, session: 0n }, reason, previousSceneUsable: false }
    runs[0].child.send('Refused', body)
    await flush()
    expect(runs).toHaveLength(2)
    expect(runs[0].child.of('Shutdown')).toHaveLength(1)
    expect(runs[1].child.of('Stage').map(h => h.body)).toEqual([original])
    runs[1].child.send('Refused', body)
    await flush()
    expect(runs).toHaveLength(2)
    expect(runs[1].child.of('Shutdown')).toHaveLength(1)
    expect(events.filter(e => e.kind === 'refused')).toEqual([])
    expect(events.at(-1)).toMatchObject({ kind: 'failed', view, revision, cause: { kind: 'Refused', body } })
  },
)

test('a host reason on an engine session refuses the revision and keeps the process', async () => {
  const { runs, events, flush } = supervised()
  await flush()
  const { command, view, revision } = runs[0].child.of('Stage')[0].body
  const reason = { host: 'governor callback failed' }
  runs[0].child.send('Refused', { ...refused, command, scope: { view, revision, session: 1n }, reason, previousSceneUsable: false })
  await flush()
  expect(runs).toHaveLength(1)
  expect(runs[0].child.of('Shutdown')).toEqual([])
  expect(events.at(-1)).toMatchObject({ kind: 'refused', view, revision, reason })
})

test('a superseded candidate parks before its successor finishes probing', async () => {
  const slow = pending<FileFacts>()
  let r!: ReturnType<typeof rig>
  const { first, script, flush, doc } = setup({
    probe: () => slow.promise,
    launch(_, send) {
      r = rig({ event: send })
      r.hello()
      return r.app
    },
  })
  await flush()
  const { command } = r.child.of('Stage')[0].body
  script.edit(p => prefer(p, first))
  await flush()
  expect(r.child.of('Stage')).toHaveLength(1)
  expect(r.child.of('Park').map(h => h.body.target)).toEqual([{ stageCommand: command }])
  doc.detach()
})

test('reset cancels in-flight preparation even without an edit', async () => {
  const slow = pending<FileFacts>()
  const probe = vi.fn((_path: string, _signal: AbortSignal) => slow.promise)
  const { doc, first, script, flush } = setup({ probe })
  script.edit(p => prefer(p, first))
  await flush()
  const [, signal] = probe.mock.calls[0]
  doc.reset()
  expect(signal.aborted).toBe(true)
  await flush()
  expect(probe.mock.calls[1][1].aborted).toBe(false)
  doc.detach()
})

test('detach inside launch shuts down the returned worker before staging', async () => {
  let worker!: ScriptedWorker
  const { doc, flush } = setup({
    launch(config, send) {
      doc.detach()
      worker = new ScriptedWorker(config, send)
      return worker
    },
  })
  await flush()
  expect(worker.shutdown).toHaveBeenCalledOnce()
  expect(worker.stages).toEqual([])
})

test('a late send receipt cannot announce a superseded stage', async () => {
  const receipts: (() => void)[] = []
  const { script, events, flush } = setup({
    launch(config, send) {
      const worker = new ScriptedWorker(config, send)
      worker.stage = (_, sent) => { receipts.push(() => sent!(BigInt(receipts.length))); return true }
      return worker
    },
  })
  await flush()
  script.edit(p => { root(p).width++ })
  await flush()
  receipts[0]()
  expect(events.filter(e => e.kind === 'staged')).toEqual([])
  receipts[1]()
  expect(events.at(-1)).toMatchObject({ kind: 'staged', revision: 2n })
})

test.for(['Invalid', 'Refused'] as const)('%s parks the previous usable scene and reports the rejection immediately', async kind => {
  const { runs, events, script, flush } = supervised()
  await flush()
  const { child } = runs[0]
  const { view, revision } = child.of('Stage')[0].body
  const scope = { view, revision, session: 1n }
  child.send('Planned', { ...plan, scope })
  child.send('Ready', { ...ready, scope })
  script.edit(p => { root(p).width++ })
  await flush()
  const stage = child.of('Stage')[1].body
  const rejection = { command: stage.command, scope: { view, revision: stage.revision, session: 0n }, previousSceneUsable: true }
  if (kind === 'Invalid') {
    const body = { ...invalid, ...rejection }
    child.send('Invalid', body)
    expect(events.at(-1)).toMatchObject({ kind: 'failed', revision: stage.revision, cause: { kind, body } })
  } else {
    child.send('Refused', { ...refused, ...rejection })
    expect(events.at(-1)).toMatchObject({ kind: 'refused', revision: stage.revision, reason: refused.reason })
  }
  expect(child.of('Park').map(h => h.body.target)).toEqual([{ scope }])
})

test('publications from another session of the serving revision are dropped and released', async () => {
  const { workers, flush, events } = setup()
  await flush()
  const w = workers[0]
  w.serve()
  const scope = { ...w.scope(), session: w.scope().session + 1n }
  const release = vi.fn()
  w.send({ kind: 'Inspection', body: { ...inspection, scope } })
  w.send({ kind: 'Picture', body: { ...picture, scope }, release })
  expect(events.filter(e => e.kind === 'Inspection' || e.kind === 'Picture')).toEqual([])
  expect(release).toHaveBeenCalledOnce()
})

test('live reset replaces the process and stages the pending snapshot as a fresh revision', async () => {
  const { doc, script, workers, flush } = setup()
  await flush()
  const old = workers[0]
  old.serve()
  script.edit(p => { root(p).width++ })
  doc.reset()
  await flush()
  expect(old.shutdown).toHaveBeenCalledOnce()
  expect(workers).toHaveLength(2)
  const next = workers[1].last
  expect(next.revision).toBeGreaterThan(old.last.revision)
  expect(next.project.compositions).toMatchObject({ [script.project.root_id]: { width: root(script.project).width } })
})

test('attach over a live view unsubscribes and shuts down its process', async () => {
  const { doc, script, workers, flush } = setup()
  await flush()
  workers[0].serve()
  const view = doc.attach(new Script(timeline().p))
  await flush()
  expect(script.listeners.size).toBe(0)
  expect(workers[0].shutdown).toHaveBeenCalledOnce()
  expect(workers[1].last.view).toBe(view)
  expect(view).not.toBe(workers[0].last.view)
})

test('a stage between child exit and pipe close moves to a fresh process', async () => {
  const { runs, script, flush, events } = supervised()
  await flush()
  const { child } = runs[0]
  child.emit('exit', 3, null)
  script.edit(p => { root(p).height++ })
  await flush()
  expect(runs).toHaveLength(2)
  const stage = runs[1].child.of('Stage')[0].body
  expect(stage.revision).toBeGreaterThan(child.of('Stage')[0].body.revision)
  child.emit('close', 3, null)
  expect(events.at(-1)).toMatchObject({ kind: 'Settled' })
  expect(events.filter(e => e.kind === 'failed')).toEqual([])
  expect(runs).toHaveLength(2)
})

test('an unsendable stage reports the wire error on its revision', async () => {
  const { flush, events } = setup({
    policy: { ...spec.policy, leadFrames: -1 },
    launch(_, send) {
      const r = rig({ event: send })
      r.hello()
      return r.app
    },
  })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'failed', revision: 1n, cause: { kind: 'Unsent', revision: 1n } })
})

test('an immaterial edit during launch cannot strand the prepared stage', async () => {
  const { script, flush, events } = setup({
    launch(config, send) {
      script.edit(p => { root(p).label = 'renamed' })
      return new ScriptedWorker(config, send)
    },
  })
  await flush()
  await flush()
  expect(events.map(e => e.kind)).toEqual(['preparing', 'staged'])
})

test('without shared delivery even an all-D3D11 graph uses software on planes', async () => {
  const { workers, first, other, flush } = setup({ delivery: 'bytes', resolve: async () => lane('d3d11va') })
  await flush()
  expect(workers[0].config.delivery).toBe('bytes')
  for (const id of [first, other]) expect(pool(workers[0].last)[id].decode_path).toEqual({ lane: 'sw' })
})

test('aborting disconnects preparation while the resolver ignores cancellation', async () => {
  const slow = pending<HwLaneResolution>()
  const resolve = vi.fn(() => slow.promise)
  const { p, host } = setup({ resolve })
  const controller = new AbortController()
  const settled = vi.fn()
  void new Preparation(host, new Set()).prepare(projectPicture(p, 1), controller.signal).then(settled, settled)
  expect(resolve).toHaveBeenCalled()
  controller.abort()
  await vi.runAllTimersAsync()
  expect(settled).toHaveBeenCalledWith(controller.signal.reason)
})

test('still codec and colour changes are immaterial but dimensions reach the picture', async () => {
  const { still, script, stages, flush } = setup()
  await flush()
  script.edit(p => {
    Object.assign(p.media_pool[still].metadata.video!, { codec: 'mjpeg', pix_fmt: 'yuvj420p', color_matrix: 'bt709' })
  })
  await flush()
  expect(stages()).toHaveLength(1)
  script.edit(p => { p.media_pool[still].metadata.video!.width = 640 })
  await flush()
  expect(stages()).toHaveLength(2)
})

test('a finished producer with a queued edit spends no retry on the obsolete stage', async () => {
  const { runs, script, events, flush } = supervised()
  await flush()
  const { child } = runs[0]
  const { command, view, revision } = child.of('Stage')[0].body
  script.edit(p => { root(p).height++ })
  await flush()
  expect(child.of('Stage')).toHaveLength(1)
  const reason = { host: 'producer closed' }
  child.send('Refused', { ...refused, command, scope: { view, revision, session: 0n }, previousSceneUsable: false, reason })
  await flush()
  expect(runs).toHaveLength(2)
  const queued = runs[1].child.of('Stage')[0].body
  expect(queued.revision).toBeGreaterThan(revision)
  runs[1].child.send('Refused', { ...refused, command: queued.command,
    scope: { view, revision: queued.revision, session: 0n }, previousSceneUsable: false, reason })
  await flush()
  expect(runs).toHaveLength(3)
  expect(runs[2].child.of('Stage')[0].body).toEqual(queued)
  expect(events.filter(e => e.kind === 'failed' || e.kind === 'refused')).toEqual([])
})

test('parking aborts preparation, keeps the newest snapshot through reset and survives process loss', async () => {
  const slow = pending<FileFacts>()
  const probe = vi.fn((_path: string, _signal: AbortSignal) => slow.promise)
  const { workers, first, doc, events, script, flush, stages } = setup({ probe })
  await flush()
  workers[0].serve()
  script.edit(p => prefer(p, first))
  await flush()
  const revision = events.at(-1)!
  doc.availability('monitor')
  expect(probe.mock.calls[0][1].aborted).toBe(true)
  expect(workers[0].park).toHaveBeenCalledOnce()
  expect(events.at(-1)).toMatchObject({ ...revision, kind: 'parked', reason: 'monitor' })
  const count = events.length
  slow.resolve(facts)
  script.edit(p => { root(p).width++ })
  doc.reset()
  expect(workers[0].shutdown).toHaveBeenCalledOnce()
  script.edit(p => { root(p).height++ })
  await flush()
  expect(events).toHaveLength(count)
  doc.availability('available')
  await flush()
  expect(stages()).toHaveLength(2)
  const { width, height } = root(script.project)
  expect(workers[1].last.project.compositions).toMatchObject({ [script.project.root_id]: { width, height } })
  doc.availability('crop')
  workers[1].send({ kind: 'Failure', reason: { kind: 'boundary' } })
  doc.availability('available')
  await flush()
  expect(workers[2].last.revision).toBeGreaterThan(workers[1].last.revision)
})

test.each(['before', 'across', 'after'])('page edges coalesce %s the park receipt and never stage a parked edit', async timing => {
  const { runs, doc, events, script, flush } = supervised()
  await flush()
  const { child, bank } = runs[0]
  const { view, revision } = child.of('Stage')[0].body
  const scope = { view, revision, session: 1n }
  child.send('Planned', { ...plan, scope })
  child.send('Ready', { ...ready, scope })
  child.send('Capacity', { ...capacity, scope })
  expect(doc.observe(sample)).toBe(true)
  const count = events.length
  doc.availability('crop')
  doc.availability('export')
  expect(doc.observe(sample)).toBe(false)
  expect(child.of('Park').map(h => h.body.target)).toEqual([{ scope }])
  function finish() {
    child.send('Retired', { ...retired, scope })
    child.send('Ended', { ...ended, scope })
    child.send('Parked', { ...park, scope })
    bank.check()
    expect(runs[0].failures()).toEqual([])
  }
  if (timing === 'after') finish()
  doc.availability('available')
  if (timing === 'across') finish()
  doc.availability('transform')
  if (timing === 'before') finish()
  script.edit(p => { root(p).width++ })
  doc.capacityChanged()
  await flush()
  expect(events.slice(count).map(e => e.kind)).toEqual(['parked'])
  expect(child.of('Stage')).toHaveLength(1)
  doc.availability('available')
  doc.availability('transform')
  script.edit(p => { root(p).width++ })
  doc.availability('available')
  doc.availability('available')
  await flush()
  expect(events.slice(count).map(e => e.kind)).toEqual(['parked', 'resumed', 'preparing', 'staged'])
  const next = child.of('Stage')[1].body
  expect(next.revision).toBeGreaterThan(revision)
  expect(next.project.compositions).toMatchObject({ [script.project.root_id]: { width: root(script.project).width } })
})

test('a late slowdown reconciles a pending edit and a current slowdown ends only its revision', async () => {
  const { doc, workers, script, flush, events } = setup()
  await flush()
  const w = workers[0]
  w.serve()
  const slow = { view: String(w.last.view), revision: String(w.last.revision), reason: 'lag' } as const
  script.edit(p => { root(p).width++ })
  doc.availability(slow)
  await flush()
  expect(w.park).not.toHaveBeenCalled()
  w.serve()
  const scope = w.scope()
  const current = { ...slow, revision: String(scope.revision) }
  doc.availability({ ...current, view: '2' })
  expect(doc.observe(sample)).toBe(true)
  doc.availability(current)
  doc.availability(current)
  doc.availability('available')
  doc.capacityChanged()
  const release = vi.fn()
  w.send({ kind: 'Picture', release, body: { ...picture, scope } })
  w.send({ kind: 'Ended', body: { ...ended, scope } })
  await flush()
  expect(w.park).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  expect(doc.observe(sample)).toBe(false)
  expect(events.at(-1)).toEqual({ kind: 'parked', view: scope.view, revision: scope.revision, reason: 'lag' })
  script.edit(p => { root(p).width++ })
  await flush()
  expect(w.last.revision).toBeGreaterThan(scope.revision)
  expect(events.slice(-3).map(e => e.kind)).toEqual(['resumed', 'preparing', 'staged'])
  const count = events.length
  script.edit(p => { root(p).height++ })
  await flush()
  expect(events.slice(count).map(e => e.kind)).toEqual(['preparing', 'staged'])
})

test('parked commits schedule no projection and replacement cannot revive a detached project', async () => {
  const { host, doc, script, events, flush } = setup()
  await flush()
  doc.availability('crop')
  const defer = vi.spyOn(host, 'defer')
  const count = events.length
  script.edit(p => { root(p).width++ })
  script.edit(() => {}, true)
  doc.availability('available')
  await flush()
  expect(defer).not.toHaveBeenCalled()
  expect(events).toHaveLength(count)
})

test('a render divisor joins document revisions without entering the project or restarting the worker', async () => {
  const { doc, flush, workers, stages, script, events } = setup()
  await flush()
  const w = workers[0]
  w.serve()
  const first = w.last
  expect(first.renderDivisor).toBe(1)
  expect(first.project).not.toHaveProperty('renderDivisor')
  doc.setRenderDivisor(2)
  doc.setRenderDivisor(2)
  await flush()
  expect(stages()).toEqual([first, { ...first, revision: first.revision + 1n, renderDivisor: 2 }])
  expect(w.park).not.toHaveBeenCalled()
  w.serve()
  doc.setRenderDivisor(2)
  expect(doc.observe(sample)).toBe(true)
  doc.setRenderDivisor(4)
  doc.setRenderDivisor(2)
  await flush()
  expect(stages()).toHaveLength(2)
  doc.setRenderDivisor(4)
  script.edit(p => { root(p).width++ })
  await flush()
  expect(w.last).toMatchObject({ renderDivisor: 4, project: {
    compositions: { [script.project.root_id]: { width: root(script.project).width } },
  } })
  w.serve()
  expect(workers).toHaveLength(1)
  expect(w.shutdown).not.toHaveBeenCalled()
  expect(events.map(e => e.kind)).toEqual(Array(3).fill(['preparing', 'staged', 'serving']).flat())
  doc.reset()
  await flush()
  expect(workers[1].last.renderDivisor).toBe(4)
  doc.availability('crop')
  doc.setRenderDivisor(1)
  await flush()
  expect(stages()).toHaveLength(4)
  doc.availability('available')
  await flush()
  expect(workers[1].last.renderDivisor).toBe(1)
  script.edit(() => {}, true)
  doc.setRenderDivisor(4)
  await flush()
  expect(stages()).toHaveLength(5)
})

test('the supervisor carries the local excess decision across Refused and Ended without parking the old scene', async () => {
  const delivery = 'shared-d3d11'
  const { governor, settings } = budgets({ delivery })
  let run!: ReturnType<typeof rig>
  const { doc, events, flush, script } = setup({
    delivery, mode: 'inspection', resolve: async () => lane('d3d11va'),
    launch(config, send) {
      run = rig({ event: send, governor, launch: { ...launch, ...config } })
      run.hello()
      return run.app
    },
  })
  doc.setRenderDivisor(2)
  await flush()
  const { child } = run
  const stage = () => child.of('Stage').at(-1)!.body
  function quote() {
    const { command, view, revision, project } = stage()
    const scope = { view, revision, session: command }
    const clips = stagedVideos({ project }).map((video, i) => ({ ...plan.clips[i], ...video }))
    const slots = clips.map(({ slot, decodePath }) => ({ ...plan.slots[slot],
      sourceKind: decodePath.lane === 'sw' ? 'planes' as const : 'd3d11' as const }))
    child.send('Planned', { ...plan, scope, command, request: command, delivery, requireHardware: true, clips, slots })
    return { command, scope }
  }
  const serve = (q: ReturnType<typeof quote>) => child.send('Ready',
    { ...ready, ...q, delivery, outputCount: 1, outputSet: q.command })
  const previous = quote()
  serve(previous)
  settings.preview_gpu_sessions = 1
  script.edit(p => { root(p).width++ })
  await flush()
  const [kept, dropped] = stagedVideos(stage()).map(v => v.layerId).sort()
  const rejected = quote()
  const reason = { admissionDenied: 'sessions' as const }
  expect(child.of('DenyPlan')[0].body).toMatchObject({ ...rejected, reason: reason.admissionDenied })
  child.send('Refused', { ...refused, ...rejected, reason, previousSceneUsable: true })
  await flush()
  expect(child.of('Park')).toEqual([])
  expect(child.of('Stage')).toHaveLength(2)
  child.send('Ended', { ...ended, ...rejected, reason })
  await flush()
  expect(child.of('Stage')).toHaveLength(3)
  expect(stage()).toMatchObject({ revision: rejected.scope.revision, renderDivisor: 2 })
  expect(stagedVideos(stage())).toEqual(expect.arrayContaining([
    expect.objectContaining({ layerId: kept, decodePath: { lane: 'd3d11va' } }),
    expect.objectContaining({ layerId: dropped, decodePath: { lane: 'sw' } }),
  ]))
  const replacement = quote()
  child.send('Ended', { ...ended, ...previous, reason: 'replaced' })
  serve(replacement)
  expect(run.failures()).toEqual([])
  expect(events.at(-1)).toMatchObject({ kind: 'serving', scope: replacement.scope })
  expect(events.some(e => e.kind === 'denied')).toBe(false)
  child.exit()
})

function excess(...layerIds: string[]) {
  return { reason: 'area' as const, detail: 'excess', degrade: { bounds: ['area' as const], asked: { sessions: 2, area: 20 }, limits: { sessions: 2, area: 10 }, layerIds } }
}

test('only new shared layers count as progress and an unused hardware entry cannot fail', async () => {
  const { host, p, first, groupId } = setup({
    delivery: 'shared-d3d11', resolve: async ({ path }) => lane(path.endsWith('.mp4') ? 'd3d11va' : 'nvdec'),
  })
  const projection = projectPicture(p, 1)
  const prepared = await new Preparation(host, new Set()).prepare(projection, new AbortController().signal)
  const video = root(p).tracks[0].layers[0].id
  const otherLane = p.compositions[groupId].tracks[0].layers[0].id
  const still = root(p).tracks[0].layers[1].id
  const stale = [otherLane, still, 'unknown']
  expect(prepared.reduce(excess(...stale).degrade)).toBeUndefined()
  const reduced = prepared.reduce(excess(...stale, video).degrade)!
  expect(reduced.degrade?.layerIds).toEqual([video])
  expect(reduced.reduce(excess(video).degrade)).toBeUndefined()
  expect(reduced.retry({ path: prepared.paths[first], version: version(p.media_pool[first]),
    decodePath: { lane: 'd3d11va' } })).toBeUndefined()
})

test('a split preserves the selected proxy and existing IDs, then a failure covers every layer of that file', async () => {
  const { script, workers, first: originalId, groupId, flush, events } = setup({
    delivery: 'shared-d3d11', resolve: async () => lane('d3d11va'),
  })
  const moved = root(script.project).tracks[0].layers[0].id
  const collision = 'sw:' + moved
  const first = 'sw:' + collision
  script.edit(p => {
    const video = root(p).tracks[0].layers[0].params
    if (video.kind !== 'VideoClip') throw Error('missing root clip')
    video.media = first
    p.media_pool[first] = { ...p.media_pool[originalId], id: first }
    prefer(p, first)
    const nested = p.compositions[groupId].tracks[0].layers[0].params
    if (nested.kind !== 'VideoClip') throw Error('missing group clip')
    nested.media = first
    const still = root(p).tracks[0].layers[1].params
    if (still.kind !== 'ImageOverlay') throw Error('missing image')
    p.media_pool[collision] = { ...p.media_pool[still.media], id: collision }
    still.media = collision
  })
  const saved = structuredClone(script.project)
  await flush()
  const w = workers[0]
  const original = w.last
  const alias = 'sw:' + first
  const reason = { admissionDenied: 'area' as const }
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason }, planDenial: excess(moved) })
  await flush()
  expect(script.project).toEqual(saved)
  expect(stagedVideos(original).map(v => v.mediaId)).toEqual([first, first])
  expect(stagedVideos(w.last)).toMatchObject([
    { layerId: moved, mediaId: alias, decodePath: { lane: 'sw' } },
    { mediaId: first, decodePath: { lane: 'd3d11va' } },
  ])
  expect(w.last.paths).toEqual({ ...original.paths, [alias]: proxy })
  expect(pool(w.last)).toEqual({ ...pool(original), [alias]: { ...pool(original)[first], decode_path: { lane: 'sw' } } })
  w.serve()
  w.send({ kind: 'SourceFailed', body: { scope: w.scope(), source: {
    path: proxy, version: pool(original)[first].version, decodePath: { lane: 'd3d11va' },
    phase: 'open', kind: 'decode', message: 'device failed',
  } } })
  await flush()
  expect(w.stages).toHaveLength(3)
  expect(stagedVideos(w.last).map(v => [v.mediaId, v.decodePath.lane])).toEqual([[first, 'sw'], [first, 'sw']])
  expect(w.last.paths).toEqual(original.paths)
  w.serve()
  expect(events.at(-1)).toMatchObject({ kind: 'serving', degrade: undefined })
})

test('a hardware failure frees space for an excluded source without making the budget choice sticky', async () => {
  const resolve = vi.fn(async () => lane('d3d11va'))
  const { workers, first, other, flush, script, events } = setup({ delivery: 'shared-d3d11', resolve })
  await flush()
  const w = workers[0]
  resolve.mockClear()
  const reason = { admissionDenied: 'area' as const }
  const moved = stagedVideos(w.last).find(v => v.mediaId === other)!
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason }, planDenial: excess(moved.layerId) })
  await flush()
  expect(stagedVideos(w.last).map(v => v.decodePath.lane)).toEqual(['d3d11va', 'sw'])
  w.serve()
  const source = { path: w.last.paths[first], version: pool(w.last)[first].version, decodePath: { lane: 'd3d11va' },
    phase: 'open', kind: 'decode', message: 'device failed' } as const
  w.send({ kind: 'SourceFailed', body: { scope: w.scope(), source } })
  await flush()
  expect(w.stages).toHaveLength(3)
  expect(resolve).not.toHaveBeenCalled()
  expect(pool(w.last)[first].decode_path.lane).toBe('sw')
  expect(pool(w.last)[other].decode_path.lane).toBe('d3d11va')
  w.serve()
  expect(events.at(-1)).toMatchObject({ kind: 'serving', degrade: undefined })
  script.edit(p => { root(p).width++ })
  await flush()
  expect(pool(w.last)[first].decode_path.lane).toBe('sw')
  expect(pool(w.last)[other].decode_path.lane).toBe('d3d11va')
})

test('regrouped cuts can reduce the remaining set only, even if the worker repeats a stale quote', async () => {
  const { workers, flush, events, script, first: media, groupId } = setup({
    delivery: 'shared-d3d11', resolve: async () => lane('d3d11va'),
  })
  script.edit(p => {
    const nested = p.compositions[groupId].tracks[0].layers[0].params
    if (nested.kind !== 'VideoClip') throw Error('missing group clip')
    nested.media = media
  })
  await flush()
  const w = workers[0]
  const [first, other] = stagedVideos(w.last).map(v => v.layerId)
  for (const id of [first, other, first]) {
    w.send({ kind: 'Ended', body: { ...ended, scope: w.scope(), reason: { admissionDenied: 'area' } }, planDenial: excess(id) })
    await flush()
  }
  expect(w.stages).toHaveLength(3)
  for (const { layerId, mediaId, decodePath } of stagedVideos(w.last)) {
    expect(mediaId).toBe('sw:' + layerId)
    expect(w.last.paths[mediaId]).toBe(w.last.paths[media])
    expect(decodePath.lane).toBe('sw')
  }
  expect(events.at(-2)).toMatchObject({ kind: 'staged', degrade: { layerIds: [first, other] } })
  expect(events.at(-1)).toMatchObject({ kind: 'failed' })
})

test.for([{ refused: 'adapter' }, { admissionDenied: 'resource' }, 'parked'] as const)(
  'a withdrawn plan cannot retry over another terminal cause %j', async reason => {
    const { workers, flush, events } = setup({ delivery: 'shared-d3d11', resolve: async () => lane('d3d11va') })
    await flush()
    const w = workers[0]
    w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason }, planDenial: excess(stagedVideos(w.last)[0].layerId) })
    await flush()
    expect(w.stages).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ reason })
  })

test('removing the other layer restores hardware even when both media IDs alias one file', async () => {
  const { workers, flush, script, first, other, events } = setup({ delivery: 'shared-d3d11', resolve: async () => lane('d3d11va') })
  script.edit(p => { p.media_pool[other] = { ...p.media_pool[first], id: other } })
  await flush()
  const w = workers[0]
  const reason = { admissionDenied: 'area' as const }
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason }, planDenial: excess(stagedVideos(w.last)[0].layerId) })
  await flush()
  expect(stagedVideos(w.last)[0].decodePath.lane).toBe('sw')
  expect(pool(w.last)[other].decode_path.lane).toBe('d3d11va')
  w.serve()
  script.edit(p => { root(p).tracks.flatMap(t => t.layers).find(l => l.params.kind === 'CompositionRef')!.enabled = false })
  await flush()
  expect(pool(w.last)[other]).toBeUndefined()
  expect(pool(w.last)[first].decode_path.lane).toBe('d3d11va')
  w.serve()
  expect(w.stages).toHaveLength(3)
  expect(events.at(-1)).toMatchObject({ kind: 'serving', degrade: undefined })
})

test('a failed hardware decoder stays on planes during a further reduction and an ordinary thread denial', async () => {
  const { workers, first, other, hidden, flush, script, events } = setup({
    delivery: 'shared-d3d11', resolve: async () => lane('d3d11va'),
  })
  script.edit(p => {
    root(p).tracks[1].enabled = true
    p.media_pool[hidden].path_abs = '/home/u/third.mp4'
  })
  await flush()
  const w = workers[0]
  w.serve()
  w.send({ kind: 'SourceFailed', body: { scope: w.scope(), source: {
    path: w.last.paths[first], version: pool(w.last)[first].version, decodePath: { lane: 'd3d11va' },
    phase: 'open', kind: 'decode', message: 'device failed',
  } } })
  await flush()
  const lanes = () => stagedVideos(w.last).map(v => v.decodePath.lane)
  expect(lanes()).toEqual(['sw', 'd3d11va', 'd3d11va'])
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason: { admissionDenied: 'area' } },
    planDenial: excess(stagedVideos(w.last).find(v => v.mediaId === other)!.layerId) })
  await flush()
  expect(lanes()).toEqual(['sw', 'd3d11va', 'sw'])
  const reason = { admissionDenied: 'threads' as const }
  w.send({ kind: 'Refused', body: { ...refused, scope: w.scope(), reason } })
  await flush()
  expect(events.at(-1)).toMatchObject({ kind: 'denied', reason })
  expect(w.stages).toHaveLength(3)
})

test('picture refusal cancels the current preparation and has no target while parked', async () => {
  let pending!: AbortSignal
  const { doc, events, flush, stages } = setup({ pictures: async (_, signal) => {
    pending = signal
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined)))
  } })
  await flush()
  doc.pictureRefused('TextPageGone')
  expect(pending.aborted).toBe(true)
  await flush()
  expect(stages()).toEqual([])
  expect(events.at(-1)).toMatchObject({ kind: 'refused' })
  doc.availability('monitor')
  doc.pictureRefused('TextPageGone')
  doc.picturesChanged()
  expect(events.at(-1)).toMatchObject({ kind: 'parked' })
})

test('cancellation as the provider returns stops assembly', async () => {
  const controller = new AbortController()
  const { host, p } = setup({ pictures: async () => { controller.abort(); return {} } })
  const preparation = new Preparation(host, new Set())
  await expect(preparation.prepare(projectPicture(p, 1), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

test('a font notification consumes a queued edit once and never retries the superseded projection', async () => {
  const { script, doc, events, flush, workers } = setup()
  await flush()
  const worker = workers[0]
  worker.serve()
  const prior = worker.last.revision
  script.edit(p => { root(p).width += 2 })
  doc.picturesChanged()
  expect(events.at(-1)).toMatchObject({ kind: 'preparing', revision: prior + 1n })
  await flush()
  expect(events.filter(e => e.kind === 'preparing')).toHaveLength(2)
  expect(worker.stages.map(s => s.revision)).toEqual([prior, prior + 1n])
  expect(worker.park).not.toHaveBeenCalled()
})

test('font invalidation during preparation keeps the serving worker until a successor is staged', async () => {
  const { host, doc, workers, flush } = setup()
  await flush()
  const worker = workers[0]
  worker.serve()
  const pending: AbortSignal[] = []
  host.pictures = async (_, signal) => {
    pending.push(signal)
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined)))
  }
  doc.picturesChanged()
  await flush()
  doc.picturesChanged()
  await flush()
  expect(pending.map(s => s.aborted)).toEqual([true, false])
  expect(worker.park).not.toHaveBeenCalled()
  doc.detach()
})

test.each(['first', 'second', undefined])('a serving picture refusal maps the key to %s and ends the view immediately', async layerId => {
  const input = (key: bigint) => ({ key, width: 1, height: 1 })
  const { workers, events, doc, flush } = setup({
    pictures: async () => ({ empty: null, first: input(0n), second: input(1n) }),
  })
  await flush()
  const worker = workers[0]
  worker.serve()
  expect(doc.observe(sample)).toBe(true)
  const picture = { key: layerId === 'first' ? 0n : layerId === 'second' ? 1n : 2n, reason: 'unavailable' }
  worker.send({ kind: 'Ended', body: { ...ended, scope: worker.scope(), reason: { refused: { picture } } } })
  expect(events.at(-1)).toEqual({ kind: 'refused', view: worker.last.view, revision: worker.last.revision,
    reason: { refused: { picture: layerId ? { ...picture, layerId } : picture } } })
  expect(doc.observe(sample)).toBe(false)
})

test('picture holds follow sent commands through rejection, same-revision restage and worker loss', async () => {
  const release = [vi.fn(), vi.fn(), vi.fn()]
  let index = 0
  const { workers, doc, flush } = setup({ pictures: async () => ({}), holdPictures: () => release[index++] })
  await flush()
  const worker = workers[0]
  worker.serve()
  doc.picturesChanged()
  await flush()
  const calls = () => release.map(f => f.mock.calls.length)
  expect(calls()).toEqual([0, 0, 0])
  worker.send({ kind: 'Refused', body: { ...refused, command: 2n, scope: { ...worker.scope(), session: 0n } } })
  expect(calls()).toEqual([0, 1, 0])
  doc.picturesChanged()
  await flush()
  worker.send({ kind: 'Ended', body: { ...ended, command: 1n, scope: worker.scope(worker.stages[0]), reason: 'replaced' } })
  expect(calls()).toEqual([1, 1, 0])
  worker.send({ kind: 'Failure', reason: { kind: 'boundary' } })
  expect(calls()).toEqual([1, 1, 1])
  worker.send({ kind: 'Exit', exit: { kind: 'lost', code: 3 } })
  expect(calls()).toEqual([1, 1, 1])
})

test('a session-zero Invalid releases the command without waiting for Ended', async () => {
  const release = vi.fn()
  const { workers, flush } = setup({ pictures: async () => ({}), holdPictures: () => release })
  await flush()
  const worker = workers[0]
  worker.send({ kind: 'Invalid', body: { ...invalid, command: 1n, scope: { ...worker.scope(), session: 0n } } })
  expect(release).toHaveBeenCalledOnce()
})

test('a Stage that overflows the control queue cannot acquire a hold after failure', async () => {
  const child = new Child()
  const write = child.stdin.write.bind(child.stdin)
  vi.spyOn(child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  const holdPictures = vi.fn(() => vi.fn())
  let run!: ReturnType<typeof rig>
  const { flush, events } = setup({
    pictures: async () => ({}), holdPictures,
    launch(_, send) {
      run = rig({ event: send, queue: { records: 0, bytes: 0n } }, undefined, child)
      return run.app
    },
  })
  await flush()
  run.hello()
  expect(events.at(-1)).toMatchObject({ kind: 'failed', cause: { kind: 'Failure', reason: { kind: 'queue' } } })
  expect(holdPictures).not.toHaveBeenCalled()
  child.exit(5)
})

test('cancellation while describing a Motif rejects the obsolete preparation', async () => {
  const controller = new AbortController()
  const { host, p } = setup({ sequences: async () => {
    controller.abort()
    return { bindings: {}, miss: vi.fn() }
  } })
  root(p).tracks[0].layers[0].params = motifLayerParams('sun', {})
  const projection = projectPicture(p, 1)
  expect(projection.motifs[0].listed).toBe(false)
  await expect(new Preparation(host, new Set()).prepare(projection, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' })
})

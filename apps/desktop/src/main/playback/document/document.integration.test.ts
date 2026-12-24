import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, test, type TestContext } from 'vitest'
import { rootComposition } from '../../state/model'
import { validate } from '../../state/validate'
import { startWorker, type Archive } from '../worker'
import { Bank, launch, sample, spec } from '../worker/testing/scripted'
import type { Body } from '../wire'
import { Preparation } from './prepare'
import { projectPicture } from './project'
import { random, Script, timeline } from './testing/fixture'
import { createDocument, type DocumentEvent, type DocumentHost } from '.'

function inspectionHost(context: TestContext) {
  const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? resolve('native/target/release/weftcut-video-host')
  if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
  if (!existsSync(binary)) {
    const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
    if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
    context.skip(reason)
  }
  const bank = new Bank()
  const children: ChildProcess[] = []
  context.onTestFinished(() => { for (const child of children) child.kill('SIGKILL') })
  const quotes: Body<'Planned'>[] = []
  const reports: Promise<Archive>[] = []
  const failures: unknown[] = []
  const host: Omit<DocumentHost, 'event'> = {
    mode: 'inspection', delivery: 'bytes', requireHardware: false, policy: spec.policy,
    hardwareLimits: () => ({ sessions: 0, area: 0 }),
    defer(run) { queueMicrotask(run) },
    stat: async () => null, probe: async () => { throw Error('unexpected proxy') },
    resolve: async () => ({ ok: true, lane: null, reason: null, device: null }),
    launch(options, send) {
      let finish!: (report: Archive) => void
      reports.push(new Promise(resolve => { finish = resolve }))
      const config = { ...launch, ...options, worker: BigInt(reports.length) }
      return startWorker({
        launch: config, binary,
        deadlines: { handshake: 60000n, graph: 60000n, shutdown: 60000n, exit: 60000n },
        after(ms, run) {
          const timer = setTimeout(run, Number(ms))
          return () => clearTimeout(timer)
        },
        env: { ...process.env, LD_LIBRARY_PATH: [resolve('resources/ffmpeg-lgpl/linux/lib'), process.env.LD_LIBRARY_PATH]
          .filter(Boolean).join(delimiter) },
        spawn(file, args, options) {
          const child = spawn(file, args, options)
          children.push(child)
          return child
        },
        queue: { records: 32, bytes: 16777216n }, tailBytes: 4096n, stderr() {},
        governor: {
          plan(q) { quotes.push(q); return bank.plan(q, config) },
          capacity: q => bank.capacity(q),
        },
        event(e) {
          if (e.kind === 'Failure') failures.push(e.reason)
          send(e)
          if (e.kind === 'Settled') finish(e.archive)
        },
      })
    },
  }
  return { host, reports, quotes, bank, failures }
}

test('inspection quotes the visible videos and preserves the crate refusal without retry', { timeout: 100000 }, async context => {
  const { p, first, other } = timeline()
  const script = new Script(p)
  const { host, bank, reports, quotes } = inspectionHost(context)
  const events: DocumentEvent[] = []
  let done!: () => void
  const finished = new Promise<void>(resolve => { done = resolve })
  const doc = createDocument({
    ...host,
    event(e) {
      events.push(e)
      if (e.kind === 'serving') script.edit(p => { rootComposition(p).color_space = 'SRgb' })
      if (e.kind === 'refused' || e.kind === 'failed' || e.kind === 'denied') {
        script.edit(p => { p.metadata.name = 'renamed' })
        queueMicrotask(() => { doc.detach(); done() })
      }
    },
  })
  doc.attach(script)
  await finished
  const [report] = await Promise.all(reports)
  validate(script.project)
  expect(events.map(e => e.kind), report.stderr).toEqual(['preparing', 'staged', 'serving', 'preparing', 'staged', 'refused'])
  expect(events.at(-1)).toMatchObject({ reason: { refused: { other: 'expected BT.709' } } })
  expect(quotes).toHaveLength(1)
  const clips = quotes[0].clips.map(({ mediaId, path, version, decodePath }) => ({ mediaId, path, version, decodePath }))
  expect(new Set(clips)).toEqual(new Set([first, other].map(mediaId => {
    const m = p.media_pool[mediaId]
    return { mediaId, path: m.path_abs, version: m.file_size + ':' + m.file_mtime, decodePath: { lane: 'sw' } }
  })))
  expect(reports).toHaveLength(1)
  expect(report.attempts.map(a => a.terminal?.kind)).toEqual(['Ended', 'Refused'])
  expect(report.exit, report.stderr).toEqual({ kind: 'clean', code: 0 })
  bank.check()
})

test('two references to a composition expand its moved layer into two software clips on the same file',
  { timeout: 100000 }, async context => {
    const { p, groupId, other } = timeline()
    const root = rootComposition(p)
    const ref = root.tracks.find(t => t.layers[0]?.params.kind === 'CompositionRef')!
    root.tracks = [ref, { ...ref, id: 'second-track', layers: [{ ...ref.layers[0], id: 'second-ref' }] }]
    root.transitions = []
    const layerId = p.compositions[groupId].tracks[0].layers[0].id
    const { host, reports, quotes, bank } = inspectionHost(context)
    const prepare = new Preparation({
      ...host, delivery: 'shared-d3d11', event() {},
      resolve: async () => ({ ok: true, lane: 'd3d11va', reason: null, device: null }),
    }, new Set())
    const original = await prepare.prepare(projectPicture(p, 1), new AbortController().signal)
    const area = root.width * root.height
    const reduced = original.reduce({ bounds: ['sessions'], layerIds: [layerId],
      asked: { sessions: 2, area: 2 * area }, limits: { sessions: 1, area: 2 * area } })!
    expect(reduced?.degrade?.layerIds).toEqual([layerId])
    const worker = host.launch(host, e => {
      if (e.kind === 'Ready' || e.kind === 'Refused' || e.kind === 'Invalid') worker.shutdown('done')
    })
    worker.stage({ ...spec, project: reduced.project, paths: reduced.paths })
    const [report] = await Promise.all(reports)
    expect(report.attempts.map(a => a.terminal?.kind), report.stderr).toEqual(['Ended'])
    expect(quotes).toHaveLength(1)
    expect(quotes[0].slots.map(s => s.sourceKind)).toEqual(['planes', 'planes'])
    const clip = { layerId, mediaId: 'sw:' + layerId, path: p.media_pool[other].path_abs, decodePath: { lane: 'sw' } }
    expect(quotes[0].clips).toMatchObject([clip, clip])
    bank.check()
  })

test.for([19, 521, 1853])('real inspection under interleaved edits with seed %i', { timeout: 120000 }, async (seed, context) => {
  const { p, first, other } = timeline()
  const script = new Script(p)
  const { host, bank, reports, quotes, failures } = inspectionHost(context)
  const pick = random(seed)
  const proxyFile = p.media_pool[first]
  p.settings.prefer_proxies = true
  p.media_pool[other].decode_route = { route: 'direct-export', quick_proxy: proxyFile.path_abs }
  async function delayed<T>(value: T) {
    for (let i = pick(5) + 1; i > 0; i--) await turn()
    return value
  }

  let view = 0n
  let attachments = 0
  let sequence = 0n
  let revision = 0n
  let wake: (() => void) | undefined
  const events: DocumentEvent[] = []
  const stale: DocumentEvent[] = []
  const doc = createDocument({
    ...host,
    stat: async () => ({ size: proxyFile.file_size, mtimeSecs: proxyFile.file_mtime }),
    probe: () => delayed(proxyFile),
    resolve: () => delayed({ ok: true, lane: null, reason: null, device: null }),
    event(e) {
      events.push(e)
      if (e.kind === 'preparing') revision = e.revision
      if (e.kind === 'serving' || e.kind === 'Inspection') {
        const scope = e.kind === 'serving' ? e.scope : e.body.scope
        const quote = quotes.find(q => q.scope.view === scope.view && q.scope.revision === scope.revision)
        const current = rootComposition(script.project)
        if (scope.view !== view || scope.revision !== revision || quote?.width !== current.width || current.color_space !== 'Bt709') {
          stale.push(e)
        }
      }
      wake?.()
    },
  })
  function attach() {
    view = doc.attach(script)
    attachments++
  }
  function edit(refuse: boolean) {
    script.edit(p => {
      const c = rootComposition(p)
      c.width += 4
      c.color_space = refuse ? 'SRgb' : 'Bt709'
    })
  }
  function observe() {
    sequence++
    return doc.observe({ ...sample, sequence, epoch: sequence, audibleUs: BigInt(pick(500000)) })
  }
  async function until(kind: DocumentEvent['kind'], from: number) {
    while (!events.slice(from).some(e => e.kind === kind)) {
      expect(failures).toEqual([])
      expect(events.filter(e => e.kind === 'failed' || e.kind === 'denied')).toEqual([])
      await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
    }
  }

  attach()
  for (let round = 0; round < 2; round++) {
    const actions = ['burst', 'refuse', 'refuse', 'stage', 'ready', 'inspect', 'attach', 'prepare']
    while (actions.length) {
      const action = actions.splice(pick(actions.length), 1)[0]
      const from = events.length
      if (action === 'attach') {
        doc.detach()
        expect(observe()).toBe(false)
        attach()
      }
      if (action === 'burst') for (let i = pick(5) + 2; i > 0; i--) edit(!!pick(2))
      edit(action === 'refuse')
      script.edit(p => { p.metadata.name = String(pick(1000)) })
      expect(observe()).toBe(false)
      if (action === 'prepare' || action === 'burst') {
        await until('preparing', from)
        for (let i = pick(3); i > 0; i--) await turn()
      } else if (action === 'refuse') await until('refused', from)
      else if (action === 'stage') await until('staged', from)
      else {
        await until('serving', from)
        expect(observe()).toBe(true)
        if (action === 'inspect') await until('Inspection', from)
      }
    }
  }
  doc.detach()
  const archives = await Promise.all(reports)
  expect(failures).toEqual([])
  expect(stale).toEqual([])
  expect(reports.length).toBeLessThanOrEqual(attachments)
  for (const archive of archives) {
    expect(archive.exit, archive.stderr).toEqual({ kind: 'clean', code: 0 })
    expect(archive.bye).toMatchObject({ fatal: null, reportingFailed: false })
  }
  bank.check()
})

test('the next edit after a fatal loop exit serves on a replacement process', { timeout: 120000 }, async context => {
  const { host, bank, reports, failures } = inspectionHost(context)
  const workers: ReturnType<typeof startWorker>[] = []
  const script = new Script(timeline().p)
  let notify!: (e: DocumentEvent) => void
  function outcome(action: () => void) {
    return new Promise<DocumentEvent>(resolve => {
      notify = resolve
      action()
    })
  }
  const doc = createDocument({
    ...host,
    launch(config, send) {
      const worker = host.launch(config, send)
      workers.push(worker)
      return worker
    },
    event(e) {
      if (e.kind === 'serving' || e.kind === 'refused' || e.kind === 'failed' || e.kind === 'denied') notify(e)
    },
  })
  expect(await outcome(() => doc.attach(script))).toMatchObject({ kind: 'serving', revision: 1n })
  const message = 'fatal presentation fault'
  const failed = await outcome(() => {
    expect(workers[0].fault({ scope: null, origin: 'page', kind: 'presentation', message })).toBe(true)
  })
  expect(failed).toMatchObject({ kind: 'failed', cause: { kind: 'Ended', body: { reason: { host: message } } } })
  const next = await outcome(() => script.edit(p => { rootComposition(p).width += 4 }))
  doc.detach()
  const archives = await Promise.all(reports)
  expect(next).toMatchObject({ kind: 'serving', revision: 2n })
  expect(archives).toHaveLength(2)
  expect(archives[0].bye?.fatal).toEqual({ host: message })
  expect(archives[0].attempts[1].terminal).toMatchObject({ kind: 'Refused', body: { reason: { host: 'producer closed' } } })
  expect(archives[1].attempts[0].revision).toBe(2n)
  expect(failures).toEqual([])
  for (const report of archives) expect(report.exit, report.stderr).toEqual({ kind: 'clean', code: 0 })
  bank.check()
})

import { beforeEach, expect, test, vi } from 'vitest'
import type { PictureIdentity } from '../../../shared/nativeViewer'
import { device } from './testing/device'
import { sendSharedPicture } from '../../frameCarrier/sharedTextureImport'
import { setup } from '../governor/testing/budgets'
import { bound, ended, launch, picture, plan, ready, replacement, rig, spec } from '../worker/testing/scripted'
import { admission } from './admission'
import { playbackLog } from './log'
import { outputProvider, type Generation } from './outputs'
import { inspection, viewer } from './policy'
import { createViewer, type ViewerPage } from './viewer'
import { readerSchedule, seeds } from './testing/readerSchedule'

beforeEach(() => vi.useFakeTimers())
const delivery = 'shared-d3d11'
const quote = { ...plan, delivery, requireHardware: true } as const
const config = { ...launch, ...viewer.launch(delivery), delivery } as const

test('byte outputs use entire separate packed buffers and refuse a frame above the launch ceiling', () => {
  const { provider } = outputProvider('bytes', device(), new Set())
  const result = provider.acquire(plan, viewer.outputCount)
  if (!('views' in result)) throw Error('expected planes')
  expect(new Set(result.views.map(v => v.buffer)).size).toBe(viewer.outputCount)
  for (const view of result.views) {
    expect(BigInt(view.buffer.byteLength)).toBe(plan.outputBytes)
    expect(view.byteLength).toBe(view.buffer.byteLength)
  }
  const limits = viewer.launch('bytes')
  expect(viewer.outputCount).toBe(viewer.policy.leadFrames + 1)
  expect(viewer.page.capacity).toBeGreaterThanOrEqual(1 + viewer.outputCount)
  expect(limits.pictures).toBe(2 * viewer.outputCount)
  expect(limits.pictureBytes).toBe(BigInt(limits.pictures) * limits.maxPayloadBytes)
  expect(config).toMatchObject({ pictures: limits.pictures, maxPayloadBytes: 0n, pictureBytes: 0n })
  const oversized = provider.acquire({ ...plan, outputBytes: limits.maxPayloadBytes + 4n }, viewer.outputCount)
  expect('reason' in oversized ? oversized : oversized.kind)
    .toMatchObject({ reason: 'refused', detail: expect.stringContaining(String(limits.maxPayloadBytes)) })
})

test.each([null, '12345678:87654321'])('adapter %s refuses once with both identities and no pool or capacity retry', async adapterLuid => {
  const { snapshot, options, buffers } = setup()
  const before = snapshot()
  const d = device()
  const notify = vi.fn()
  const host = admission(options, delivery, notify, outputProvider(delivery, d, new Set()).provider, d.luid)
  const answer = host.plan({ ...quote, adapterLuid }, new Map())
  expect(answer).toMatchObject({
    reason: 'refused', detail: expect.stringContaining(`workerLuid=${adapterLuid} poolLuid=${d.luid}`),
  })
  expect(d.pools).toEqual([])
  host.finished(quote.scope.session)
  buffers.release(buffers.reserve('motif', 1))
  await Promise.resolve()
  expect(notify).not.toHaveBeenCalled()
  expect(snapshot()).toEqual(before)
})

test.each(['duplicate', 1, 2, 3] as const)('a duplicate or tagged handle (%s) unwinds the whole partial grant', fault => {
  const d = device()
  const open = d.gpu.openPool.getMockImplementation()!
  d.gpu.openPool.mockImplementation(() => {
    const pool = open()
    if (d.pools.length === 2) {
      if (fault === 'duplicate') pool.handle = () => Buffer.from(d.pools[0].handle)
      else pool.handle()[0] |= fault
    }
    return pool
  })
  const live = new Set<never>()
  const { provider } = outputProvider(delivery, d, live)
  expect(provider.acquire(quote, viewer.outputCount)).toMatchObject({ reason: 'refused' })
  expect(live.size).toBe(0)
  expect(d.pools.length).toBeGreaterThan(1)
  for (const pool of d.pools) expect(pool.close).toHaveBeenCalledOnce()
})

function fixture() {
  const d = device()
  const { options, snapshot } = setup()
  const before = snapshot()
  const sink = { line: vi.fn(), failure: vi.fn(), diagnostic: vi.fn() }
  const log = playbackLog(sink)
  const frame = {} as Electron.WebFrameMain
  const imports: { handle: Buffer, release: ReturnType<typeof vi.fn>, final(): void }[] = []
  const tags: PictureIdentity[] = []
  const page: ViewerPage = {
    ...d, send: vi.fn(),
    texture(tag, texture, released) {
      return sendSharedPicture(info => {
        const ref = { handle: info.textureInfo.handle.ntHandle!, release: vi.fn(), final: info.allReferencesReleased! }
        imports.push(ref)
        return ref as unknown as Electron.SharedTextureImported
      }, async (_, tag) => { tags.push(tag) }, frame, texture, tag, released)
    },
  }
  const view = createViewer(page, log)
  function start() {
    const outputs = view.launch(delivery)
    const governor = admission(options, delivery, vi.fn(), outputs.provider, d.luid)
    const releases: ReturnType<typeof vi.fn>[] = []
    const r = rig({
      launch: config, governor,
      event(e) {
        outputs.event(e)
        if (e.kind === 'Ready') {
          view.serve(e.body.scope)
          view.observe(picture.publication.epoch)
        }
        if (e.kind === 'Picture') {
          const release = vi.fn(e.release)
          releases.push(release)
          view.publish({ ...e, release })
        }
      },
    })
    r.quote()
    const grant = r.child.of('Grant')[0]?.body
    if (grant) r.child.send('Ready', { ...ready, delivery, outputCount: viewer.outputCount })
    function publish(output: number) {
      r.child.send('Picture', { ...picture, delivery: 'shared-d3d11',
        publication: { ...picture.publication, ticket: BigInt(releases.length + 1), output } })
    }
    return { ...r, publish, grant, releases }
  }
  return { start, view, imports, tags, d, before, snapshot, sink, log }
}

test('a shared set stays open for independent imports after the ledger returns its lease', () => {
  const d = device()
  const { options, snapshot } = setup()
  const before = snapshot()
  const { provider, sessions } = outputProvider(delivery, d, new Set())
  const governor = admission(options, delivery, vi.fn(), provider, d.luid)
  const r = rig({ launch: config, governor })
  r.quote()
  r.child.send('Ready', { ...ready, delivery, outputCount: viewer.outputCount })
  const set = sessions.get(ready.scope.session)!
  // A publication loan normally pins the ledger itself. Hold a separate
  // import so the ledger can return its lease while the pool still has a reader.
  const last = set.imports!.retain(vi.fn())
  r.child.send('Picture', { ...picture, delivery: 'shared-d3d11' })
  const first = set.imports!.retain(r.pictures()[0].release)
  r.child.send('Ended', ended)
  first()
  expect(r.failures()).toEqual([])
  for (const pool of d.pools) expect(pool.close).not.toHaveBeenCalled()
  expect(sessions.get(ready.scope.session)).toBe(set)
  last()
  for (const pool of d.pools) expect(pool.close).toHaveBeenCalledOnce()
  expect(sessions.has(ready.scope.session)).toBe(false)
  expect(snapshot()).toEqual(before)
})

test.for(seeds)('shared imports survive view end, worker exit and late callbacks, seed %i', async seed => {
  const { start, view, imports, tags, d, before, snapshot } = fixture()
  const { first, late, last } = readerSchedule(seed, viewer.outputCount)
  const old = start()
  const pools = d.pools.slice()
  expect(old.grant.outputs).toMatchObject({
    kind: 'shared-d3d11', adapterLuid: d.luid, ownerPid: process.pid, alpha: 'premultiplied',
    handles: pools.map(p => p.handle.readBigUInt64LE()),
  })
  expect(d.gpu.openPool).toHaveBeenCalledWith({ use: 'copy', format: 'rgba', width: quote.width, height: quote.height })
  for (const i of pools.keys()) old.publish(i)
  await vi.advanceTimersByTimeAsync(0)
  expect(old.failures()).toEqual([])
  expect(imports.map(i => i.handle)).toEqual(pools.map(p => p.handle))
  for (const ref of imports) expect(ref.release).toHaveBeenCalledOnce()
  expect(tags[first]).toMatchObject({ positionUs: String(picture.publication.positionUs), delivery })
  expect(old.child.of('Release')).toEqual([])
  imports[first].final()
  imports[first].final()
  expect(old.child.of('Release').map(h => h.body.output)).toEqual([first])
  old.publish(first)
  view.end()
  for (const pool of pools) expect(pool.close).not.toHaveBeenCalled()
  old.child.exit(5)
  for (const i of late) imports[i].final()
  imports.at(-1)!.final()
  await vi.runAllTimersAsync()
  expect(old.releases[last]).not.toHaveBeenCalled()
  for (const pool of pools) expect(pool.close).not.toHaveBeenCalled()
  expect(snapshot()).not.toEqual(before)
  const next = start()
  next.publish(last)
  expect(pools.map(p => p.handle)).not.toContainEqual(imports.at(-1)!.handle)
  imports[last].final()
  for (const release of old.releases) expect(release).toHaveBeenCalledOnce()
  for (const pool of pools) expect(pool.close).toHaveBeenCalledOnce()
  expect(next.child.of('Release')).toEqual([])
  imports.at(-1)!.final()
  next.child.send('Ended', ended)
  expect(snapshot()).toEqual(before)
})

test.each(['Ended', 'exit'])('GPU loss burns lent outputs through %s even when callbacks cross or never arrive', retirement => {
  const { start, view, imports, d, before, snapshot } = fixture()
  const r = start()
  r.publish(0)
  r.publish(1)
  view.gpuLost()
  view.end()
  imports[0].final()
  for (const pool of d.pools) expect(pool.close).not.toHaveBeenCalled()
  if (retirement === 'Ended') r.child.send('Ended', ended)
  else r.child.exit(5)
  expect(r.child.of('Release')).toEqual([])
  expect(snapshot()).toEqual(before)
  for (const pool of d.pools) expect(pool.close).toHaveBeenCalledOnce()
  const next = start()
  next.publish(1)
  imports[1].final()
  expect(next.child.of('Release')).toEqual([])
  for (const release of r.releases) expect(release).toHaveBeenCalledOnce()
  imports.at(-1)!.final()
  next.child.exit()
  expect(snapshot()).toEqual(before)
})

test('missing callbacks quarantine whole sets up to the desktop limit, including across process death', () => {
  const { start, view, imports, d, before, snapshot } = fixture()
  for (let i = 0; i < viewer.sets; i++) {
    const worker = start()
    worker.publish(0)
    view.end()
    worker.child.exit(5)
  }
  const refused = start()
  expect(refused.child.of('DenyPlan').map(h => h.body.detail)).toEqual([expect.stringContaining('Viewer sets')])
  expect(d.pools).toHaveLength(viewer.sets * viewer.outputCount)
  for (const pool of d.pools) expect(pool.close).not.toHaveBeenCalled()
  imports[0].final()
  const replacement = start()
  expect(replacement.grant).toBeDefined()
  replacement.child.exit()
  view.gpuLost()
  expect(snapshot()).toEqual(before)
})

test('sampled viewer lines include page lifetime and delivery without logging payloads', async () => {
  const { start, imports, sink, log } = fixture()
  log.serving()
  const worker = start()
  for (let i = 0; i < viewer.outputCount; i++) worker.publish(i)
  await vi.advanceTimersByTimeAsync(inspection.cadenceMs)
  for (const ref of imports) ref.final()
  await vi.advanceTimersByTimeAsync(inspection.summaryMs - inspection.cadenceMs)
  expect(sink.line).toHaveBeenCalledOnce()
  expect(sink.line.mock.calls[0][0]).toContain(`"heldMs":${inspection.cadenceMs}`)
  expect(sink.line.mock.calls[0][0]).toContain(delivery)
  log.cancel()
  expect(sink.line.mock.calls.at(-1)![0]).toContain(`"id":"${imports.length}"`)
})

function planesPage() {
  const ids: string[] = []
  const page: ViewerPage = {
    ...device(), texture: vi.fn(),
    send(message) { if (message.kind === 'picture') ids.push(message.picture.id) },
  }
  const view = createViewer(page, playbackLog({ line: vi.fn(), diagnostic: vi.fn(), failure: vi.fn() }))
  function start() {
    const outputs = view.launch('bytes')
    const grant = outputs.provider.acquire(plan, viewer.outputCount)
    if (!('views' in grant)) throw Error('missing planes')
    const { views } = grant
    outputs.event({ kind: 'Ready', body: ready })
    view.serve(ready.scope)
    view.observe(picture.publication.epoch)
    function publish(output = 0, outputSet = ready.outputSet) {
      const release = vi.fn()
      const body = { ...picture, publication: { ...picture.publication, output, outputSet } }
      view.publish({ kind: 'Picture', body, bytes: views[output], release })
      return release
    }
    return { publish, event: outputs.event, lease: grant.lease }
  }
  const limit = viewer.sets * viewer.outputCount
  function fill() {
    for (let i = 0; i < limit; i++) {
      const old = start()
      const release = old.publish()
      view.end()
      expect(release).toHaveBeenCalledOnce()
      old.lease.release()
    }
    expect(ids).toHaveLength(limit)
  }
  return { page, view, ids, limit, start, fill }
}

test('a queued publication without a journal row leaves the newer publication untouched', () => {
  const { page, view, ids, limit, start, fill } = planesPage()
  fill()
  const worker = start()
  const newer = { ...picture.publication, ticket: picture.publication.ticket + 1n }
  const row = { publication: newer }
  page.stage = row
  const release = worker.publish()
  expect(ids).toHaveLength(limit)
  expect(row).toStrictEqual({ publication: newer })
  view.acknowledge(ids[0])
  expect(ids).toHaveLength(limit + 1)
  view.acknowledge(ids.at(-1)!)
  expect(release).toHaveBeenCalledOnce()
  expect(row).toStrictEqual({ publication: newer })
  worker.lease.release()
})

test.each(['ended', 'wrong set'])('a picture with an unavailable destination (%s) is returned without delivery', cause => {
  const { view, ids, start } = planesPage()
  const worker = start()
  if (cause === 'ended') worker.event({ kind: 'Ended', body: ended })
  const release = worker.publish(0, cause === 'ended' ? ready.outputSet : ready.outputSet + 1n)
  expect(ids).toEqual([])
  expect(release).toHaveBeenCalledOnce()
  view.end()
  expect(release).toHaveBeenCalledOnce()
  worker.lease.release()
})

test('only an outstanding IPC id frees one place, even across view changes', () => {
  const { view, ids, limit, start, fill } = planesPage()
  fill()
  const current = start()
  const first = current.publish()
  const next = current.publish(1)
  expect(ids).toHaveLength(limit)
  view.acknowledge('unknown')
  expect(ids).toHaveLength(limit)
  view.acknowledge(ids[0])
  expect(ids).toHaveLength(limit + 1)
  view.acknowledge(ids[0])
  expect(ids).toHaveLength(limit + 1)
  expect(first).not.toHaveBeenCalled()
  view.acknowledge(ids.at(-1)!)
  expect(first).toHaveBeenCalledOnce()
  expect(ids).toHaveLength(limit + 2)
  expect(next).not.toHaveBeenCalled()
  view.acknowledge(ids.at(-1)!)
  expect(next).toHaveBeenCalledOnce()
  current.lease.release()
})

test.each(['epoch change', 'revision change', 'view end'])('a waiting loan goes back unsent on %s', change => {
  const { view, ids, limit, start, fill } = planesPage()
  fill()
  const current = start()
  const release = current.publish()
  expect(release).not.toHaveBeenCalled()
  if (change === 'epoch change') view.observe(picture.publication.epoch + 1n)
  if (change === 'revision change') view.preparing()
  if (change === 'view end') view.end()
  expect(release).toHaveBeenCalledOnce()
  view.acknowledge(ids[0])
  expect(ids).toHaveLength(limit)
  view.end()
  expect(release).toHaveBeenCalledOnce()
  current.lease.release()
})

test('a new document inherits no occupied IPC places from the lost renderer', () => {
  const { view, ids, start, fill, limit } = planesPage()
  fill()
  view.gone()
  const current = start()
  const release = current.publish()
  expect(ids).toHaveLength(limit + 1)
  view.acknowledge(ids[0])
  expect(release).not.toHaveBeenCalled()
  view.acknowledge(ids.at(-1)!)
  expect(release).toHaveBeenCalledOnce()
  current.lease.release()
})

test('diagnostics preserve device paths and ratios while picture payloads stay out of the log', () => {
  const sink = { line: vi.fn(), diagnostic: vi.fn(), failure: vi.fn() }
  const log = playbackLog(sink)
  const event = log.launch(1n)
  event({ kind: 'Picture', body: picture, bytes: Uint8Array.of(33), release: vi.fn() })
  expect(sink.diagnostic).not.toHaveBeenCalled()
  const message = 'open /dev/dri/renderD9 failed at 30000/1001'
  event({ kind: 'Failure', reason: { kind: 'io', error: Error(message) } })
  expect(sink.line.mock.calls[0][0]).toContain(message)
})

test('idle intervals are silent and each interval with a non-exact tick still reports', () => {
  const { sink, log } = fixture()
  const exact = { exact: 10, late: 0, hold: 0, none: 0, stale: 0, older: 0, space: 0, medianFrames: 0, maxFrames: 0 }
  log.serving()
  const advance = () => vi.advanceTimersByTime(inspection.summaryMs)
  advance()
  log.summary(exact)
  advance()
  expect(sink.line).not.toHaveBeenCalled()
  for (const outcome of ['hold', 'hold', 'none', 'late']) {
    const ticks = { ...exact, [outcome]: 1 }
    log.summary(ticks)
    advance()
    expect(sink.line.mock.calls).toEqual([['[native-video] Picture ' + JSON.stringify({ ticks })]])
    sink.line.mockClear()
  }
  advance()
  expect(sink.line).not.toHaveBeenCalled()
  log.cancel()
})

test.each(['exit', 'ended', 'transfer failure'] as const)('IOSurface rights and charges follow worker and reader ownership through %s', retirement => {
  const delivery = 'shared-iosurface'
  const { options, snapshot } = setup()
  const before = snapshot()
  const handles = Array.from({ length: viewer.outputCount }, (_, i) => Buffer.alloc(8, i + 1))
  const pool = { handles, send: vi.fn(), close: vi.fn() }
  const channel = { name: 'example', accept: vi.fn(), close: vi.fn(), allocate: vi.fn(() => pool) }
  const texture = vi.fn<ViewerPage['texture']>(async () => {})
  const view = createViewer({ gpu: null, luid: null, texture, send: vi.fn() },
    playbackLog({ line: vi.fn(), diagnostic: vi.fn(), failure: vi.fn() }))
  const outputs = view.launch(channel)
  const governor = admission(options, delivery, vi.fn(), outputs.provider)
  const r = rig({ launch: { ...launch, ...viewer.launch(delivery), delivery }, rendezvous: channel, governor,
    event(e) {
      outputs.event(e)
      if (e.kind === 'Ready') {
        view.serve(e.body.scope)
        view.observe(picture.publication.epoch)
      }
      if (e.kind === 'Picture') view.publish(e)
    },
  })
  r.stage()
  expect(channel.accept).toHaveBeenCalledExactlyOnceWith(r.child.pid)
  const sent: bigint[] = []
  pool.send.mockImplementation((ids: bigint[]) => {
    expect(r.child.of('Grant')).toEqual([])
    if (retirement === 'transfer failure') throw Error('send refused')
    sent.push(...ids)
  })
  r.child.send('Planned', { ...plan, adapterLuid: null, delivery, requireHardware: true })
  if (retirement === 'transfer failure') {
    expect(r.failures()).toMatchObject([{ kind: 'host', error: Error('send refused') }])
    expect(r.child.of('Grant')).toEqual([])
    expect(pool.close).toHaveBeenCalledOnce()
    expect(snapshot()).toEqual(before)
    r.child.exit(2)
    expect(channel.close).toHaveBeenCalledOnce()
    return
  }
  const grant = r.child.of('Grant')[0].body.outputs
  if (grant.kind !== delivery) throw Error('missing IOSurface grant')
  expect(grant).toMatchObject({ width: plan.width, height: plan.height, format: 'rgba8', alpha: 'premultiplied' })
  expect(channel.allocate).toHaveBeenCalledExactlyOnceWith(plan.width, plan.height, viewer.outputCount)
  expect(new Set(grant.reservationIds).size).toBe(viewer.outputCount)
  expect(sent).toEqual(grant.reservationIds)
  r.child.send('Ready', { ...ready, delivery, outputCount: viewer.outputCount })
  for (const [output, handle] of handles.entries()) {
    r.child.send('Picture', { ...picture, delivery, publication: { ...picture.publication, output, ticket: BigInt(output + 1) } })
    expect(texture.mock.calls[output]).toEqual([expect.objectContaining({ delivery }),
      { width: plan.width, height: plan.height, handle, format: 'rgba' }, expect.any(Function)])
  }
  expect(r.failures()).toEqual([])
  if (retirement === 'ended') r.child.send('Ended', ended)
  r.child.exit(5)
  expect(channel.close).toHaveBeenCalledOnce()
  for (const [, , finish] of texture.mock.calls) {
    expect(pool.close).not.toHaveBeenCalled()
    expect(snapshot().buffers.preview_bytes).toBe(Number(plan.outputBytes) * viewer.outputCount)
    finish()
    finish()
  }
  expect(pool.close).toHaveBeenCalledOnce()
  expect(snapshot()).toEqual(before)
  expect(r.child.of('Release')).toEqual([])
})

test('an IOSurface plan without required hardware sends no rights and returns every charge', () => {
  const delivery = 'shared-iosurface'
  const { options, snapshot } = setup()
  const before = snapshot()
  const pool = { handles: Array.from({ length: viewer.outputCount }, () => Buffer.alloc(8, 1)), send: vi.fn(), close: vi.fn() }
  const channel = { name: 'example', accept: vi.fn(), close: vi.fn(), allocate: () => pool }
  const { provider } = outputProvider(channel, { gpu: null, luid: null }, new Set())
  const governor = admission(options, delivery, vi.fn(), provider)
  const r = rig({ launch: { ...launch, ...viewer.launch(delivery), delivery }, rendezvous: channel, governor })
  r.hello()
  r.app.stage({ ...spec, requireHardware: false })
  r.child.send('Planned', { ...plan, delivery, adapterLuid: null, requireHardware: false })
  expect(r.child.of('DenyPlan')[0].body.detail).toContain('require hardware')
  expect(pool.send).not.toHaveBeenCalled()
  expect(pool.close).toHaveBeenCalledOnce()
  expect(snapshot()).toEqual(before)
  r.child.exit(2)
})

test.each(['worker', 'reader'])('IOSurface set capacity returns only after both owners release, %s first', first => {
  const { options, snapshot } = setup()
  const before = snapshot()
  const close = vi.fn()
  const channel = {
    name: 'test', accept: vi.fn(), close: vi.fn(),
    allocate: () => ({ handles: Array.from({ length: viewer.outputCount }, () => Buffer.alloc(8)), send: vi.fn(), close }),
  }
  const live = new Set<Generation>()
  const { provider, sessions } = outputProvider(channel, { gpu: null, luid: null }, live)
  const delivery = 'shared-iosurface'
  const governor = admission(options, delivery, vi.fn(), provider)
  const r = rig({ launch: { ...launch, ...viewer.launch(delivery), delivery }, rendezvous: channel, governor })
  r.quote()
  r.child.send('Ready', { ...ready, delivery, outputCount: viewer.outputCount })
  const generation = sessions.get(plan.scope.session)!
  r.child.send('Picture', { ...picture, delivery })
  const releaseReader = generation.imports!.retain(r.pictures()[0].release)
  const retire = () => r.child.send('Ended', ended)
  const owners = first === 'worker' ? [retire, releaseReader] : [releaseReader, retire]
  owners[0]()
  expect(live.has(generation)).toBe(true)
  expect(snapshot().buffers.preview_bytes).toBeGreaterThanOrEqual(Number(plan.outputBytes) * viewer.outputCount)
  expect(close).not.toHaveBeenCalled()
  owners[1]()
  expect(r.failures()).toEqual([])
  expect(close).toHaveBeenCalledOnce()
  expect(live.has(generation)).toBe(false)
  expect(sessions.has(plan.scope.session)).toBe(false)
  expect(snapshot()).toEqual(before)
})

test.each(['bytes', 'shared-d3d11', 'shared-iosurface'] as const)(
  '%s binds each scaled quote and keeps retired storage charged through its last reader', delivery => {
    const d = device()
    const { options, snapshot } = setup()
    const before = snapshot()
    const channel = { name: 'example', accept: vi.fn(), close: vi.fn(), allocate: vi.fn(() => ({
      handles: Array.from({ length: viewer.outputCount }, () => Buffer.alloc(8)), send: vi.fn(), close: vi.fn(),
    })) }
    const delivered: PictureIdentity[] = []
    const release: (() => void)[] = []
    const view = createViewer({
      ...d,
      send(m) {
        if (m.kind === 'picture') {
          delivered.push(m.picture)
          expect(m.bytes.byteLength).toBe(m.picture.width * m.picture.height * 4)
          release.push(() => view.acknowledge(m.picture.id))
        }
      },
      async texture(tag, texture, finish) {
        delivered.push(tag)
        expect(texture).toMatchObject({ width: tag.width, height: tag.height })
        release.push(finish)
      },
    }, playbackLog({ line: vi.fn(), diagnostic: vi.fn(), failure: vi.fn() }))
    const route = delivery === 'shared-iosurface' ? channel : delivery
    const outputs = view.launch(route)
    const governor = admission(options, delivery, vi.fn(), outputs.provider, d.luid)
    const r = rig({
      launch: { ...launch, ...viewer.launch(delivery), delivery }, governor,
      rendezvous: delivery === 'shared-iosurface' ? channel : undefined,
      event(e) {
        outputs.event(e)
        if (e.kind === 'Ready') {
          view.serve(e.body.scope)
          view.observe(picture.publication.epoch)
        }
        if (e.kind === 'Picture') view.publish(e)
      },
    })
    r.hello()
    let held = 0
    for (const [i, q, opening, width, height] of [[0, plan, ready, 161, 120], [1, replacement, bound, 81, 60]] as const) {
      const requireHardware = delivery !== 'bytes'
      const renderDivisor = i === 0 ? 2 : 4
      const { scope } = q
      const outputBytes = BigInt(width * height * 4)
      r.app.stage({ ...spec, revision: scope.revision, requireHardware, renderDivisor, project: { width: 321, height: 239 } })
      expect(r.child.of('Stage')[i].body.renderDivisor).toBe(renderDivisor)
      const scaled = { ...q, delivery, requireHardware, width, height, outputBytes, targetBytes: outputBytes * 3n }
      r.child.send('Planned', scaled)
      const grant = r.child.of('Grant')[i].body.outputs
      expect(grant).toMatchObject({ kind: delivery, width, height })
      if (delivery === 'bytes') expect(grant).toMatchObject({ bytesPerOutput: outputBytes })
      if (delivery === 'shared-d3d11') expect(d.gpu.openPool).toHaveBeenCalledWith({ use: 'copy', format: 'rgba', width, height })
      if (delivery === 'shared-iosurface') expect(channel.allocate).toHaveBeenCalledWith(width, height, viewer.outputCount)
      if (i) r.child.send('Ended', { ...ended, reason: 'replaced' })
      r.child.send('Ready', { ...opening, delivery, outputCount: viewer.outputCount })
      const publication = { ...picture.publication, outputSet: opening.outputSet, ticket: picture.publication.ticket + BigInt(i) }
      r.child.send('Picture', { ...picture, delivery, scope, publication }, r.child.sent,
        Buffer.alloc(delivery === 'bytes' ? Number(outputBytes) : 0))
      expect(delivered[i]).toMatchObject({ delivery, width, height, revision: String(scope.revision) })
      const cost = Number(outputBytes) * viewer.outputCount
      const fixed = Number(scaled.sceneBytes + scaled.targetBytes)
      expect(snapshot().buffers.preview_bytes).toBe(fixed + cost + held)
      if (i) release[0]()
      expect(snapshot().buffers.preview_bytes).toBe(fixed + cost)
      held = cost
    }
    release[1]()
    expect(r.failures()).toEqual([])
    r.child.exit(5)
    governor.unsubscribe()
    expect(snapshot()).toEqual(before)
  },
)

test('the packed ceiling admits a scaled composition up to the last byte', () => {
  const { provider } = outputProvider('bytes', device(), new Set())
  const { maxPayloadBytes } = viewer.launch('bytes')
  const quote = (width: number, height: number) => ({ ...plan, width, height, outputBytes: BigInt(width * height * 4) })
  expect(provider.acquire(quote(7680, 4320), 1)).toMatchObject({ reason: 'refused' })
  const scaled = provider.acquire(quote(3840, 2160), 1)
  if (!('views' in scaled)) throw Error('expected scaled storage')
  expect(scaled.views[0].byteLength).toBe(Number(maxPayloadBytes))
  scaled.lease.release()
})

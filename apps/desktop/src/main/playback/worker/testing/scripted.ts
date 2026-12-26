import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect } from 'vitest'
import { decode, encode, type Body, type From, type Header, type Scope } from '../../wire'
import { version } from '../../wire/codec'
import { frame, limits } from '../../wire/testing/corpus'
import { startWorker, type Archive, type Event, type Host, type Launch, type Lease, type Spec } from '..'

export const launch: Launch = {
  worker: 29n, mode: 'viewer', delivery: 'bytes', maxHeaderBytes: 4194304n, maxPayloadBytes: 8294400n,
  lifecycle: 64, progress: 2, pictures: 4, pictureBytes: 33177600n, progressUs: 100000n,
  retirementMs: 30000n, seekSeedUs: 1000000n, seekMinUs: 250000n,
  seekMaxUs: 3000000n, seekHistoryWeight: 3,
}
export const ceilings = { maxHeaderBytes: Number(launch.maxHeaderBytes), maxPayloadBytes: launch.maxPayloadBytes }
export const scope = { view: 7n, revision: 11n, session: 1n }
export const next = { ...scope, revision: 12n, session: 2n }
export const spec: Spec = {
  view: scope.view, revision: scope.revision, renderDivisor: 1, output: 'rgba8', project: {}, paths: {}, requireHardware: false,
  policy: { pictureLead: 0, pictureBehind: 0, leadFrames: 0, observationExpiryUs: 1000000n, cutLookaheadUs: 0n,
    decodeAhead: false, prepareNext: false, gpuTimeoutMs: 10000n },
}
export const sample = { epoch: 1n, sequence: 1n, audibleUs: 0n, playing: false, pageObservedUs: null, mainSendUs: null }
export const problem = { scope, origin: 'page', kind: 'delivery', message: 'failed' } as const
export const bye: Body<'Bye'> = { command: 1n, reason: 'done', fatal: null, lastSession: null, reportingFailed: false }
export const denial = { reason: 'bytes', detail: 'busy' } as const

function body<K extends From<'worker'>>(kind: K, name: string): Body<K> {
  const { header } = decode('worker', frame(name), limits)
  if (header.kind !== kind) throw Error(name)
  return header.body as Body<K>
}

export const plan: Body<'Planned'> = {
  ...body('Planned', 'planned.full'), delivery: 'bytes',
  slots: body('Capacity', 'capacity.full').slots,
  clips: body('Planned', 'planned.full').clips.map(c => ({ ...c, decodePath: { lane: 'sw' } })), retained: [], preparationPossible: true,
}
export const ready = body('Ready', 'ready.bytes')
export const ended = body('Ended', 'ended.Parked')
export const park = body('Parked', 'parked.bound')
export const invalid = body('Invalid', 'invalid.project')
export const refused = body('Refused', 'refused.Adapter')
export const progress = body('Progress', 'progress.empty')
export const capacity = body('Capacity', 'capacity.full')
export const picture = body('Picture', 'picture.bytes')
export const inspection = body('Inspection', 'inspection.empty')
export const retired = { scope, credits: [1n, 2n], fixedReservations: [] }
export const withdrawal = { scope, request: 2n, kind: 'capacity' } as const
export const voidPlan = { scope, request: 1n, kind: 'plan' } as const
export const replacement = { ...plan, scope: next, command: 2n, request: 3n }
export const bound = { ...ready, scope: next, command: 2n, outputSet: ready.outputSet + 1n }
export const deadlines = { handshake: 11n, graph: 17n, shutdown: 23n, exit: 29n }

export class Clock {
  now = 0n
  pending = new Map<() => void, bigint>()
  after = (ms: bigint, run: () => void) => {
    this.pending.set(run, this.now + ms)
    return () => this.pending.delete(run)
  }
  tick(ms: bigint) {
    this.now += ms
    for (const [run, due] of this.pending) if (due <= this.now && this.pending.delete(run)) run()
  }
}

export class Child extends EventEmitter {
  pid = 123
  stdout = new PassThrough()
  stdin = new PassThrough()
  stderr = new PassThrough()
  signals: string[] = []
  writes: Header<From<'main'>>[] = []
  serial = 0n
  constructor() {
    super()
    this.stdin.on('data', (bytes: Buffer) => this.writes.push(decode('main', bytes, ceilings).header))
  }
  kill(signal: string) { this.signals.push(signal); return true }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
  get sent() { return BigInt(this.writes.length - 1) }
  of<K extends From<'main'>>(kind: K) {
    return this.writes.filter(h => h.kind === kind) as Header<K>[]
  }
  send<K extends Exclude<From<'worker'>, 'HelloAck'>>(kind: K, body: Body<K>, seen = this.sent,
    bytes = kind === 'Picture' && 'delivery' in body && body.delivery === 'bytes' ? Buffer.alloc(8, 9) : Buffer.alloc(0)) {
    this.stdout.write(encode('worker', { kind, body, serial: ++this.serial, worker: launch.worker, seen } as Header<From<'worker'>>, ceilings, bytes))
  }
}

export class Bank {
  loans: { kind: string, session: bigint, calls: number, lease: Lease }[] = []
  views: Uint8Array[] = []
  loan(kind: string, scope: Scope) {
    const entry = { kind, session: scope.session, calls: 0, lease: { release() { entry.calls++ } } }
    this.loans.push(entry)
    return entry.lease
  }
  counts() { return this.loans.map(l => l.calls) }
  check() { expect(this.counts()).toEqual(this.loans.map(() => 1)) }
  plan(p: Body<'Planned'>, config = launch, count = 2) {
    const size = p.slots.length
    const fixed = this.loan('fixed', p.scope)
    const lease = this.loan('set', p.scope)
    const outputs = config.mode === 'inspection' ? { kind: 'inspection' as const, lease }
      : config.delivery === 'shared-d3d11' ? {
        kind: 'shared-d3d11' as const, lease, ownerPid: 4200, adapterLuid: p.adapterLuid ?? '', handles: [(1n << 62n) + p.command - 1n, 424n + p.command - 1n],
      } : { kind: 'bytes' as const, lease, views: Array.from({ length: count }, () => {
        const v = new Uint8Array(Number(p.outputBytes))
        this.views.push(v)
        return v
      }) }
    return { fixed, outputs, decoderThreads: size, softwareThreads: 4, maxActiveDecoders: size, allowSpare: p.preparationPossible,
      retainedCredits: p.retained.map(r => r.credit) }
  }
  capacity(q: Body<'Capacity'>) { return q.slots.map(() => this.loan('credit', q.scope)) }
}

export function rig(options: Partial<Host> = {}, bank = new Bank(), child = new Child()) {
  const clock = new Clock()
  const events: Event[] = []
  const config = options.launch ?? launch
  const host: Host = {
    launch: config, binary: 'worker', env: {}, spawn: () => child, after: clock.after, deadlines,
    queue: { records: 16, bytes: 10000000n }, tailBytes: 64n, stderr() {},
    governor: { plan: p => bank.plan(p, config), capacity: q => bank.capacity(q) },
    ...options, event(e) { events.push(e); options.event?.(e) },
  }
  const app = startWorker(host)
  function hello() {
    child.emit('spawn')
    child.stdout.write(encode('worker', { kind: 'HelloAck', worker: config.worker, body: {
      mode: config.mode, delivery: config.delivery, features: [], ...version,
      limits: { maxHeaderBytes: Number(config.maxHeaderBytes), maxPayloadBytes: config.maxPayloadBytes },
    } }, ceilings))
  }
  function stage() {
    hello()
    app.stage({ ...spec, requireHardware: config.delivery !== 'bytes' })
  }
  function quote() {
    stage()
    child.send('Planned', { ...plan, delivery: config.delivery, requireHardware: config.delivery !== 'bytes' })
  }
  function serve() {
    quote()
    child.send('Ready', { ...ready, delivery: config.delivery, outputCount: config.mode === 'inspection' ? 1 : 2 })
  }
  function archive(): Archive {
    const last = events.at(-1)
    expect(events.filter(e => e.kind === 'Exit')).toHaveLength(1)
    expect(events.filter(e => e.kind === 'Settled')).toHaveLength(1)
    if (last?.kind !== 'Settled') throw Error('Missing final archive')
    return last.archive
  }
  function unusable() {
    expect([app.stage(spec), app.park(), app.observe(sample), app.fault(problem), app.shutdown('again')]).toEqual(Array(5).fill(false))
  }
  return { child, bank, events, clock, app, hello, stage, quote, serve, archive, unusable,
    pictures: () => events.filter(e => e.kind === 'Picture'),
    failures: () => events.filter(e => e.kind === 'Failure').map(e => e.reason) }
}
export type Rig = ReturnType<typeof rig>

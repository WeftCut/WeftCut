import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { expect, test, vi, type TestContext } from 'vitest'
import { decode, encode, Reader, type Json, type WorkerHeader } from '../wire'
import { startWorker, type Archive, type Event, type Host, type Worker } from '.'
import { Bank, ceilings, Clock, deadlines, launch, rig, sample, spec } from './testing/scripted'

const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? resolve('native/target/release/weftcut-video-host')
const project: Record<string, Json> = JSON.parse(readFileSync('native/video/tests/snapshot.json', 'utf8'))
project.media_pool = { bars: {
  kind: 'Video', version: 'revision', decode_path: { lane: 'sw' },
  metadata: { video: { width: 192, height: 144, pix_fmt: 'yuv420p' } },
} }
const scene = { ...spec, project, paths: { bars: resolve('native/media/tests/fixtures/tiny_h264_25.ts') } }

function drive(app: Worker, event: Event) {
  switch (event.kind) {
    case 'HelloAck': app.stage(scene); break
    case 'Ready': app.observe(sample); break
    case 'Picture': case 'Inspection':
      if (event.kind === 'Picture') event.release()
      if (event.body.scope.revision === scene.revision) app.stage({ ...scene, revision: scene.revision + 1n })
      else app.park()
      break
    case 'Parked': app.shutdown('done'); break
  }
}

type Frame = { header: WorkerHeader, bytes: Buffer, payload: Uint8Array }

function replay(config: typeof launch, frames: Frame[]) {
  for (let n = 0; n <= frames.length; n++) {
    for (const end of [0, 2, 3, 4, 5, 6, 101, 'signal', 'io', 'deadline', 'protocol']) {
      const bank = new Bank()
      const last = frames[n - 1]?.header
      const outstanding = last?.kind === 'Picture' ? last.body : undefined
      const r = rig({
        launch: config, governor: { plan: p => bank.plan(p, config, 1), capacity: q => bank.capacity(q) },
        event(e) {
          if (e.kind === 'Picture' && e.body.publication.ticket === outstanding?.publication.ticket) return
          drive(r.app, e)
        },
      }, bank)
      const { child, clock } = r
      child.emit('spawn')
      const finished = new Set<bigint>()
      const returned = new Set<bigint>()
      for (const { header, bytes } of frames.slice(0, n)) {
        child.stdout.write(bytes)
        if (header.kind === 'Ended') finished.add(header.body.scope.session)
        if (header.kind === 'Retired') for (const id of header.body.credits) returned.add(id)
        let credit = 0n
        for (const l of bank.loans) {
          const due = l.kind === 'credit' ? returned.has(++credit) : finished.has(l.session)
          expect(l.calls, header.kind + ' ' + l.kind).toBe(Number(due))
        }
      }
      expect(r.failures(), 'valid prefix ' + n).toEqual([])
      const count = r.pictures().length
      const charged = bank.counts()
      if (end === 'io') child.stdout.emit('error', Error('pipe'))
      else if (end === 'protocol') child.stdout.write(Buffer.alloc(24))
      else if (end === 'deadline') {
        if (!clock.pending.size) r.app.shutdown('lost')
        clock.tick(Object.values(deadlines).reduce((a, b) => a + b))
        expect(r.failures()[0]?.kind).toBe('deadline')
        clock.tick(deadlines.exit)
        expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
      } else child.stdout.emit('end')
      if (end === 'io' || end === 'protocol') expect(r.failures()[0]?.kind).toBe(end)
      r.unusable()
      for (const f of frames.slice(n)) child.stdout.write(f.bytes)
      expect(r.pictures()).toHaveLength(count)
      expect(bank.counts()).toEqual(charged)
      if (typeof end === 'number') child.exit(end)
      else child.exit(null, 'SIGKILL')
      const report = r.archive()
      if (outstanding) {
        const { scope, publication } = outstanding
        expect(report.retained).toEqual([{ scope, publication }])
        expect(bank.loans.filter(l => !l.calls)).toMatchObject([{ kind: 'set', session: scope.session }])
        r.pictures().at(-1)?.release()
      } else expect(report.retained).toEqual([])
      bank.check()
      r.unusable()
    }
  }
}

async function runReal(context: TestContext, config: typeof launch, outputs: number,
  react: (app: Worker, e: Event) => void, reader?: Reader<'worker'>) {
  if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
  if (!existsSync(binary)) {
    const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
    if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
    context.skip(reason)
  }
  const bank = new Bank()
  const events: Event[] = []
  const releases: bigint[] = []
  let child: ChildProcessWithoutNullStreams | undefined
  const kill = () => { child?.kill('SIGKILL') }
  context.onTestFinished(kill)
  let finish!: (value: Archive) => void
  const finished = new Promise<Archive>(resolve => { finish = resolve })
  const host: Host = {
    binary, launch: config, env: {
      ...process.env, LD_LIBRARY_PATH: [resolve('resources/ffmpeg-lgpl/linux/lib'), process.env.LD_LIBRARY_PATH]
        .filter(Boolean).join(delimiter),
    },
    spawn(file, args, options) {
      child = spawn(file, args, options)
      if (reader) child.stdout.on('data', (b: Buffer) => reader.push(b))
      const write = child.stdin.write.bind(child.stdin)
      vi.spyOn(child.stdin, 'write').mockImplementation((bytes: Buffer) => {
        const { header } = decode('main', bytes, ceilings)
        if (header.kind === 'Release') releases.push(header.body.ticket)
        return write(bytes)
      })
      return child
    },
    deadlines, after: new Clock().after, queue: { records: 32, bytes: 16777216n }, tailBytes: 4096n, stderr() {},
    governor: { plan: p => bank.plan(p, config, outputs), capacity: q => bank.capacity(q) },
    event(e) {
      events.push(e)
      if (e.kind === 'Settled') finish(e.archive)
      else if (e.kind === 'Failure') kill()
      else react(app, e)
    },
  }
  const app = startWorker(host)
  try {
    const report = await finished
    expect(events.find(e => e.kind === 'Failure'), report.stderr).toBeUndefined()
    expect(report.exit, report.stderr).toEqual({ kind: 'clean', code: 0 })
    expect(report.bye).toMatchObject({ fatal: null, reportingFailed: false })
    expect(report.diagnosis).toBeUndefined()
    expect(report.retained).toEqual([])
    bank.check()
    return { events, report, bank, releases }
  } finally { kill() }
}

for (const mode of ['inspection', 'viewer'] as const) {
  test('real replacement and every broken prefix ' + mode, { timeout: 100000 }, async context => {
    const config = { ...launch, mode }
    const frames: Frame[] = []
    const reader = new Reader('worker', ceilings, {
      picture: (_, size) => new Uint8Array(Number(size)),
      record(header, payload) {
        if (payload) frames.push({ header, payload, bytes: encode('worker', header, ceilings, payload) })
      },
    })
    const { events, report, bank } = await runReal(context, config, 1, drive, reader)
    expect(reader.error).toBeUndefined()
    expect(events.filter(e => e.kind !== 'Progress').map(e => e.kind)).toEqual([
      'HelloAck', 'Planned', 'Ready', mode === 'viewer' ? 'Picture' : 'Inspection', 'Planned', 'Ended', 'Ready',
      mode === 'viewer' ? 'Picture' : 'Inspection', 'Ended', 'Parked', 'Bye', 'Exit', 'Settled',
    ])
    expect(report.attempts.map(a => a.terminal)).toMatchObject([
      { kind: 'Ended', body: { reason: 'replaced' } }, { kind: 'Ended', body: { reason: 'parked' } },
    ])
    expect(report.attempts.every(a => a.complete && a.finalCounters?.published)).toBe(true)
    const pixels = frames.filter(f => f.header.kind === 'Picture')
    for (const e of events) {
      if (e.kind !== 'Picture' && e.kind !== 'Inspection') continue
      expect(e.body.selections).toHaveLength(1)
      if (e.kind === 'Picture') {
        const i = Number(e.body.scope.revision - scene.revision)
        expect(e.bytes === bank.views[i]).toBe(true)
        expect(e.bytes?.length).toBe(320 * 240 * 4)
        expect(e.bytes?.some(b => b !== 0)).toBe(true)
        expect(Buffer.from(bank.views[i]).equals(pixels[i].payload)).toBe(true)
        expect(report.attempts[i].finalCounters?.released).toBe(1n)
      }
    }
    replay(config, frames)
  })
}

function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed * limit / 0x100000000)
  }
}

test.for([19, 521, 1271, 1853])('interleaved viewer actions with seed %i', { timeout: 120000 }, async (seed, context) => {
  const pick = random(seed)
  const outputs = 2 + pick(3)
  const shutdownLive = pick(2) === 1
  const staged: bigint[] = []
  const returned: bigint[] = []
  const liveReturns: bigint[] = []
  const held = new Map<Extract<Event, { kind: 'Picture' }>, number>()
  let revision = scene.revision
  let sequence = 0n
  let serving: bigint | undefined
  let remaining = 16
  let parking = false
  let closing = false

  function stage(app: Worker) {
    staged.push(++revision)
    app.stage({ ...scene, revision, policy: { ...scene.policy, leadFrames: 2, decodeAhead: true,
      prepareNext: true, cutLookaheadUs: 500000n, observationExpiryUs: 60000000n } })
  }

  function seek(app: Worker) {
    sequence++
    app.observe({ ...sample, sequence, epoch: sequence, audibleUs: BigInt(pick(450000)), playing: pick(2) === 1 })
  }

  function step(app: Worker, e: Event) {
    if (e.kind === 'Ready') serving = e.body.scope.session
    if (e.kind === 'Ended' && e.body.scope.session === serving) serving = undefined
    // Leave at least one output free even if the only later events are pictures.
    if (e.kind === 'Picture') held.set(e, pick(outputs))
    for (const [pic, wait] of held) {
      if (wait && e.kind !== 'Bye') {
        held.set(pic, wait - 1)
        continue
      }
      held.delete(pic)
      pic.release()
      returned.push(pic.body.publication.ticket)
      if (pic.body.scope.session === serving) liveReturns.push(pic.body.publication.ticket)
    }

    if (e.kind === 'HelloAck') return stage(app)
    if (e.kind === 'Invalid' || e.kind === 'Refused') return app.shutdown('rejected')
    if (e.kind === 'Ended' && e.body.scope.revision === revision && !closing && !parking) {
      return app.shutdown('unexpected end')
    }
    if (e.kind === 'Parked' && parking) {
      parking = false
      return closing ? app.shutdown('parked') : stage(app)
    }
    if (closing || parking || (e.kind !== 'Planned' && e.kind !== 'Ready' && e.kind !== 'Picture')) return
    if (e.body.scope.revision !== revision) return
    if (e.kind === 'Planned' && remaining && pick(5) === 0) {
      remaining--
      return stage(app)
    }
    if (e.kind === 'Ready') return seek(app)
    if (e.kind !== 'Picture') return
    if (!remaining) {
      closing = true
      if (shutdownLive) return app.shutdown('live')
      parking = true
      return app.park()
    }
    remaining--
    const action = pick(6)
    if (action === 0) {
      parking = true
      app.park()
    } else if (action === 1) stage(app)
    else seek(app)
  }

  const { events, report, releases } = await runReal(context, { ...launch, pictures: 2 * outputs }, outputs, step)
  expect(events.find(e => e.kind === 'Invalid' || e.kind === 'Refused')).toBeUndefined()
  expect(report.bye?.reason).toBe(shutdownLive ? 'live' : 'parked')
  const delivered = events.filter(e => e.kind === 'Picture').map(e => e.body.publication.ticket)
  expect(delivered.length).toBeGreaterThan(0)
  expect(new Set(returned)).toEqual(new Set(delivered))
  expect(new Set(returned).size).toBe(returned.length)
  expect(returned).toHaveLength(delivered.length)
  expect(releases).toEqual(liveReturns)
  expect(report.attempts.map(a => a.revision)).toEqual(staged)
  expect(report.attempts.every(a => a.complete)).toBe(true)
})

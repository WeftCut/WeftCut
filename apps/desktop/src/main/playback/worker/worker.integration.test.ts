import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { expect, test, vi, type TestContext } from 'vitest'
import { decode, encode, Reader, type Json, type WorkerHeader } from '../wire'
import { openSurfaces } from '../desktop/iosurface'
import { setup } from '../governor/testing/budgets'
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
  react: (app: Worker, e: Event) => void, reader?: Reader<'worker'>, governor?: Host['governor'], pullPicture?: Host['pullPicture']) {
  if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
  if (!existsSync(binary)) {
    const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
    if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
    context.skip(reason)
  }
  const bank = new Bank()
  const events: Event[] = []
  const releases: bigint[] = []
  const stages: bigint[] = []
  const uploads: bigint[] = []
  const requests = new Map<bigint, bigint>()
  const questions = new Reader('worker', ceilings, {
    record(header) {
      if (header.kind === 'PictureRequest') requests.set(header.body.request, header.body.key)
    },
  })
  let child: ChildProcessWithoutNullStreams | undefined
  const kill = () => { child?.kill('SIGKILL') }
  context.onTestFinished(kill)
  let finish!: (value: Archive) => void
  const finished = new Promise<Archive>(resolve => { finish = resolve })
  const host: Host = {
    binary, launch: config,
    pullPicture,
    rendezvous: config.delivery === 'shared-iosurface' ? openSurfaces(binary) : undefined, env: {
      ...process.env, LD_LIBRARY_PATH: [resolve('resources/ffmpeg-lgpl/linux/lib'), process.env.LD_LIBRARY_PATH]
        .filter(Boolean).join(delimiter),
    },
    spawn(file, args, options) {
      child = spawn(file, args, options)
      if (pullPicture) child.stdout.on('data', (b: Buffer) => questions.push(b))
      if (reader) child.stdout.on('data', (b: Buffer) => reader.push(b))
      const write = child.stdin.write.bind(child.stdin)
      vi.spyOn(child.stdin, 'write').mockImplementation((bytes: Buffer) => {
        const { header } = decode('main', bytes, ceilings)
        if (header.kind === 'Stage') stages.push(header.body.revision)
        if (header.kind === 'PictureAnswer' && header.body.reason === null) uploads.push(requests.get(header.body.request)!)
        if (header.kind === 'Release') releases.push(header.body.ticket)
        return write(bytes)
      })
      return child
    },
    deadlines, after: new Clock().after, queue: { records: 32, bytes: 16777216n }, tailBytes: 4096n, stderr() {},
    governor: governor ?? { plan: p => bank.plan(p, config, outputs), capacity: q => bank.capacity(q) },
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
    return { events, report, bank, releases, uploads, stages }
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

test('real viewer places a supplied title and reuses the shared key through denial, replacement and relaunch',
  { timeout: 120000 }, async context => {
    const fixed = (value: number) => ({ mode: 'Static', value })
    const params = {
      kind: 'Text', content: 'Title', color: { mode: 'Static', value: { r: 255, g: 255, b: 255, a: 255 } },
      opacity: fixed(1), transform: {
        position: { mode: 'XY', x: fixed(5), y: fixed(4) }, anchor_x: fixed(0.5), anchor_y: fixed(0.25),
        scale_x: fixed(1), scale_y: fixed(1), rotation_deg: fixed(0),
      },
    }
    const title = { enabled: true, id: 'title', t_start_us: 0, t_end_us: 1_000_000, params }
    const project = { schema_version: 8, root_id: 'root', compositions: { root: {
      width: 8, height: 6, fps: { num: 30, den: 1 }, duration_us: 1_000_000, color_space: 'Bt709',
      tracks: [{ enabled: true, layers: [title, { ...title, id: 'empty' }] }], transitions: [],
    } } }
    const red = Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255)
    const blue = Uint8Array.of(0, 0, 255, 255, 255, 255, 0, 255)
    const stage = (app: Worker, revision: bigint) => {
      const key = revision === 1n || revision === 5n ? 11n : 12n
      app.stage({ ...spec, project, revision, pictures: {
        title: { key, width: 2, height: 1, frame: { x: -1.5, y: -1, width: 7, height: 8 } },
        empty: null,
      } })
    }
    const { governor, snapshot } = setup({ outputs: {
      kind: 'bytes',
      acquire: p => ({ kind: 'bytes', views: [new Uint8Array(Number(p.outputBytes))], lease: { release() {} } }),
    } })
    const before = snapshot()
    for (const worker of [launch.worker, launch.worker + 1n]) {
      const config = { ...launch, worker, storeBytes: BigInt(red.length) }
      const delivered: Uint8Array[] = []
      const charges: number[] = []
      const { report, events, uploads, stages } = await runReal(context, config, 1, (app, e) => {
        switch (e.kind) {
          case 'HelloAck': return stage(app, 1n)
          case 'Ready':
            charges.push(snapshot().buffers.preview_bytes)
            return app.observe(sample)
          case 'Picture': {
            delivered.push(e.bytes!.slice())
            e.release()
            const revision = e.body.scope.revision
            return revision === 5n ? app.shutdown('done') : stage(app, revision + 1n)
          }
          case 'Ended':
            if (e.body.scope.revision === 2n) return stage(app, 3n)
            break
          case 'Refused': if (e.body.scope.revision !== 2n || !e.body.scope.session) app.shutdown('refused'); break
          case 'Unsent': case 'Invalid': app.shutdown('failed'); break
        }
      }, undefined, {
        plan: (p, existing) => p.scope.revision === 2n ? { reason: 'bytes', detail: 'busy' } : governor.plan(p, existing),
        capacity: q => governor.capacity(q),
      }, async ({ key }) => key === 11n ? red : blue)
      expect(report.bye?.reason).toBe('done')
      expect(uploads).toEqual([11n, 12n, 11n])
      expect(stages).toEqual([1n, 2n, 3n, 4n, 5n])
      expect(report.attempts.map(a => a.finalCounters?.decoder.stillsReused)).toEqual([0n, 0n, 0n, 1n, 0n])
      expect(report.attempts[1].planDenial?.reason).toBe('bytes')
      const plans = events.filter(e => e.kind === 'Planned').map(e => e.body)
      expect(plans[0].sceneBytes).toBeGreaterThan(0n)
      expect(charges).toEqual(plans.filter(p => p.scope.revision !== 2n).map(p =>
        Number(p.sceneBytes + p.targetBytes + p.outputBytes)))
      expect(snapshot()).toEqual(before)
      expect(delivered).toEqual([red, blue, blue, red].map(pixels => {
        const expected = new Uint8Array(8 * 6 * 4)
        expected.set(pixels, (3 * 8 + 3) * 4)
        return expected
      }))
    }
  })

function titles(revision: bigint) {
  const fixture = structuredClone(project)
  const root = (fixture.compositions as Record<string, { tracks: { layers: { params: Record<string, Json> }[] }[] }>).timeline
  const base = root.tracks[0].layers[0]
  const layers = ['last', 'first', 'middle'].map((id, index) => ({
    ...base, id, enabled: revision !== 2n,
    effects: revision === 1n && !index ? [{}] : [],
    params: { kind: 'Text', content: id, transform: base.params.transform, opacity: base.params.opacity,
      color: { mode: 'Static', value: { r: 255, g: 255, b: 255, a: 255 } } },
  }))
  root.tracks[0].layers = [
    { ...base, params: { kind: 'Color', width: 320, height: 240, color: layers[0].params.color } }, ...layers,
  ]
  const input = (key: bigint) => ({ key, width: 2, height: 1 })
  return { ...spec, project: fixture, revision, pictures: { last: input(91n), first: input(2n), middle: input(12n) } }
}

test('the real worker refuses effects, skips hidden titles and requests three visible keys only once', { timeout: 120000 }, async context => {
  const pulled: bigint[] = []
  const counts: number[] = []
  const sent = vi.fn()
  const visible = titles(3n)
  const { report, events, uploads, stages } = await runReal(context, { ...launch, storeBytes: 24n }, 1, (app, e) => {
    if (e.kind === 'HelloAck') app.stage(titles(1n), sent)
    if (e.kind === 'Refused') {
      counts.push(pulled.length)
      if (e.body.scope.revision === 1n) app.stage(titles(2n), sent)
      else app.shutdown('unexpected refusal')
    }
    if (e.kind === 'Ready') {
      counts.push(pulled.length)
      if (counts.length === 4) app.shutdown('done')
      else app.stage(visible, sent)
    }
    if (e.kind === 'Unsent' || e.kind === 'Invalid') app.shutdown('unexpected rejection')
  }, undefined, undefined, async input => {
    pulled.push(input.key)
    return new Uint8Array(8)
  })
  expect(report.bye?.reason).toBe('done')
  expect(events.filter(e => e.kind === 'Refused')).toMatchObject([
    { body: { reason: { refused: { other: expect.stringContaining('effects') } } } },
  ])
  expect(counts).toEqual([0, 0, 3, 3])
  expect(pulled).toEqual([2n, 12n, 91n])
  expect(uploads).toEqual(pulled)
  expect(stages).toEqual([1n, 2n, 3n, 3n])
  expect(sent).toHaveBeenCalledTimes(4)
  expect(report.attempts.map(a => a.revision)).toEqual([1n, 2n, 3n, 3n])
})

test('the real worker quotes supplied titles with no Picture payload allowance', { timeout: 120000 }, async context => {
  const delivery: Host['launch']['delivery'] = process.platform === 'win32' ? 'shared-d3d11' : process.platform === 'darwin' ? 'shared-iosurface' : 'bytes'
  const config: Host['launch'] = { ...launch, mode: delivery === 'bytes' ? 'inspection' as const : 'viewer' as const,
    delivery, storeBytes: 24n, maxPayloadBytes: 0n, pictureBytes: 0n }
  const { report, events, uploads, stages } = await runReal(context, config, 1, (app, e) => {
    if (e.kind === 'HelloAck') app.stage({ ...titles(3n), requireHardware: config.mode === 'viewer' })
    if (e.kind === 'Ended') app.shutdown('quoted')
    if (e.kind === 'Unsent' || e.kind === 'Invalid' || (e.kind === 'Refused' && !e.body.scope.session)) app.shutdown('unexpected')
  }, undefined, {
    plan: () => ({ reason: 'bytes', detail: 'quote only' }),
    capacity: () => [],
  }, () => new Uint8Array(8))
  expect(report.bye?.reason).toBe('quoted')
  expect(events.filter(e => e.kind === 'Planned')).toMatchObject([{ body: { delivery } }])
  expect(uploads).toEqual([])
  expect(stages).toEqual([3n])
})

test('the real adapter refuses time-varying text before requesting any absent key', { timeout: 120000 }, async context => {
  const scenarios = ['Typewriter', 'animated color']
  const pull = vi.fn(() => new Uint8Array(8))
  function stage(app: Worker, i: number) {
    const scene = titles(3n + BigInt(i))
    const root = (scene.project.compositions as Record<string, { tracks: { layers: { params: Record<string, Json> }[] }[] }>).timeline
    const p = root.tracks[0].layers.at(-1)!.params
    if (i === 0) p.intro = 'Typewriter'
    else p.color = {
      mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' },
      value: [50, 175].map((a, j) => ({ id: 'key' + j, t_us: j * 100_000, value: { r: 5, g: 7, b: 9, a },
        segment: { kind: 'Linear' }, continuity: 'Broken', in: { mode: 'Free', x: 1, y: 1 }, out: { mode: 'Free', x: 0, y: 0 } })),
    }
    app.stage(scene)
  }
  const { events, uploads } = await runReal(context, { ...launch, storeBytes: 24n }, 1, (app, event) => {
    if (event.kind === 'HelloAck') stage(app, 0)
    if (event.kind === 'Refused' && event.body.scope.revision === 3n) stage(app, 1)
    else if (['Refused', 'Unsent', 'Invalid', 'Ready'].includes(event.kind)) app.shutdown('done')
  }, undefined, undefined, pull)
  expect(events.filter(e => e.kind === 'Refused')).toMatchObject(scenarios.map(name => ({
    body: { reason: { refused: { other: expect.stringContaining(name) } } },
  })))
  expect(pull).not.toHaveBeenCalled()
  expect(uploads).toEqual([])
})

function captions(revision: bigint) {
  const duration = 100_000
  const count = 300
  const fixture = titles(revision)
  const root = (fixture.project.compositions as Record<string, { tracks: { layers: Record<string, Json>[] }[] }>).timeline
  const base = root.tracks[0].layers[1]
  const layers = Array.from({ length: count }, (_, i) => ({
    ...base, id: 'line' + i, t_start_us: i * duration, t_end_us: (i + 1) * duration,
  }))
  Object.assign(root, { duration_us: count * duration, fps: { num: 10, den: 1 } })
  root.tracks[0].layers = layers
  const pictures = Object.fromEntries(layers.map(({ id }, i) => [id, { key: BigInt(i), width: 2, height: 1 }]))
  return { ...fixture, pictures, policy: { ...spec.policy, pictureLead: 1, pictureBehind: 1 } }
}

test('a cold caption track stages once and pulls only the visited stretch and its window', { timeout: 120000 }, async context => {
  const track = captions(3n)
  const start = 101n
  const finish = start + 4n
  const seen: bigint[] = []
  const pulls: bigint[] = []
  const colors: number[] = []
  const { report, stages, uploads } = await runReal(context, { ...launch, storeBytes: 8n }, 1, (app, e) => {
    if (e.kind === 'HelloAck') app.stage(track)
    if (e.kind === 'Ready') app.observe({ ...sample, audibleUs: start * 100_000n })
    if (e.kind === 'Picture') {
      seen.push(e.body.publication.index)
      colors.push(e.bytes![0])
      e.release()
      if (seen.length === 1) app.observe({ ...sample, epoch: 2n, sequence: 2n, playing: true, audibleUs: start * 100_000n })
      if (e.body.publication.index >= finish) app.shutdown('done')
    }
    if (['Refused', 'Invalid', 'Unsent'].includes(e.kind)) app.shutdown('failed')
  }, undefined, undefined, ({ key }) => {
    pulls.push(key)
    return Uint8Array.of(Number(key), 0, 0, 255, 0, 0, 0, 255)
  })
  expect(seen[0]).toBe(start)
  expect(colors).toEqual(seen.map(i => Number(i)))
  expect(stages).toEqual([3n])
  expect(report.bye?.reason).toBe('done')
  expect(seen.at(-1)!).toBeGreaterThanOrEqual(finish)
  expect(uploads).toContain(start)
  for (const index of seen) expect(uploads).toContain(index)
  const { pictureLead, pictureBehind, observationExpiryUs } = track.policy
  const last = start + observationExpiryUs / 100_000n + BigInt(pictureLead)
  expect(pulls.every(i => i >= start - BigInt(pictureBehind) && i <= last)).toBe(true)
})

test('a serving pull survives a replacement grant and feeds both revisions once', { timeout: 120000 }, async context => {
  let worker!: Worker
  let resolve!: (bytes: Uint8Array) => void
  const pending = new Promise<Uint8Array>(answer => { resolve = answer })
  const pulls: AbortSignal[] = []
  const first = captions(3n)
  first.policy.pictureLead = 0
  const { report, stages, uploads } = await runReal(context, { ...launch, storeBytes: 8n }, 1, (app, e) => {
    worker = app
    if (e.kind === 'HelloAck') app.stage(first)
    if (e.kind === 'Ready') app.observe(sample)
    if (e.kind === 'Planned' && e.body.scope.revision === 4n) resolve(new Uint8Array(8).fill(255))
    if (e.kind === 'Picture') {
      e.release()
      if (e.body.scope.revision === 4n) app.shutdown('done')
    }
    if (['Refused', 'Invalid', 'Unsent'].includes(e.kind)) app.shutdown('failed')
  }, undefined, undefined, (_, cancellation) => {
    pulls.push(cancellation)
    if (pulls.length === 1) {
      queueMicrotask(() => worker.stage({ ...first, revision: 4n }))
    }
    return pending
  })
  expect(report.bye?.reason).toBe('done')
  expect(pulls).toHaveLength(1)
  expect(pulls[0].aborted).toBe(false)
  expect(stages).toEqual([3n, 4n])
  expect(uploads).toEqual([0n])
})

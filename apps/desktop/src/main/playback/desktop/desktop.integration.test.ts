import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { rootComposition } from '../../state/model'
import type { DocumentEvent } from '../document'
import { random, Script, timeline } from '../document/testing/fixture'
import { setup } from '../governor/testing/budgets'
import { startWorker, type Archive, type Lease } from '../worker'
import { pageConditions, slowReasons } from '../../../shared/nativeViewer'
import { createClock } from '../../../renderer/render/native/clock'
import { timeUsAtFrame } from '../../state/snap'
import { createPlayback } from '.'
import { installation, viewer } from './policy'
import { readerSchedule, seeds } from './testing/readerSchedule'

test.for(seeds.flatMap(seed => [false, true].map(deliver => ({ seed, deliver }))))(
  'desktop across editor and workspace changes, viewer=$deliver seed=$seed',
  { timeout: 120_000 }, async ({ seed, deliver }, context) => {
    const installed = installation(process.cwd(), process.platform, process.env)
    const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? installed.binary
    if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
    if (!existsSync(binary)) {
      const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
      if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
      context.skip(reason)
    }

    const { options, snapshot } = setup()
    const before = snapshot()
    const children: ChildProcess[] = []
    const guarded = new Set<number>()
    const released = new Set<number>()
    const archives = new Map<bigint, Archive>()
    const outside: unknown[] = []
    const failures: unknown[] = []
    const events: DocumentEvent[] = []
    const lines: string[] = []
    const parked: string[] = []
    const clears: number[] = []
    const decoders = new Set<Lease>()
    let plannedWidth = 0
    const pick = random(seed)
    const { p, first, other } = timeline()
    const proxy = p.media_pool[first]
    p.settings.prefer_proxies = true
    p.media_pool[other].decode_route = { route: 'direct-export', quick_proxy: proxy.path_abs }
    let script: Script | null = null
    let serving = false
    let position = 0
    let reads = 0
    let frame = 0
    const { num, den } = rootComposition(p).fps
    const clock = createClock(sample => {
      reads++
      if (!serving) outside.push(sample)
      host.observe(sample)
    })
    function tick(playing = false) {
      clock.request(playing)
      return clock.tick({ target: p.root_id, positionUs: position, rawUs: position, playing,
        nowMs: performance.now() })
    }
    let probe: 'answer' | 'late' | 'never' = 'answer'
    let late: (() => void) | undefined
    let probing = false
    let wake: (() => void) | undefined
    type Loan = { calls: number, epoch: string, audibleUs?: bigint, id?: string, view?: Uint8Array, copy?: Uint8Array }
    const readers: Loan[] = []
    const loans: Loan[] = []
    const expiry = deliver && seed === seeds[0]
    let expired = false
    let resumed = false
    let automatic = false
    const host = createPlayback({
      delivery: 'bytes',
      viewer: deliver ? {
        gpu: null, luid: null,
        async texture() { failures.push('unexpected texture') },
        send(message) {
          if (message.kind !== 'picture') return
          const loan = loans.at(-1)!
          if (message.picture.epoch !== loan.epoch) failures.push('epoch lost precision')
          if (loan.view !== message.bytes) failures.push('copied before IPC')
          if (readers.some(r => r.view === message.bytes)) failures.push('reused a lent destination')
          loan.copy = message.bytes.slice()
          loan.id = message.picture.id
          if (automatic) host.acknowledge!(loan.id)
          else readers.push(loan)
        },
      } : undefined,
      project: () => script, budgets: options, exists: existsSync,
      process: {
        ...installed, binary,
        guard(pid) { guarded.add(pid) }, release(pid) { released.add(pid) },
        spawn(file, args, options) {
          const child = spawn(file, args, options)
          children.push(child)
          return child
        },
      },
      files: {
        statAsync: async () => null,
        probeMedia: () => new Promise(resolve => {
          const answer = () => resolve(JSON.stringify(proxy))
          if (probe === 'answer') answer()
          if (probe === 'late') late = answer
          probing = true
          wake?.()
        }),
      },
      resolve: async () => ({ ok: false, lane: null, device: null, reason: 'software' }),
      epochBase: 1n << 63n,
      control(message) {
        if (message.kind === 'clear' && message.reason === 'parked') clears.push(decoders.size)
        clock.control(message)
        if (message.kind === 'open') tick()
      },
      start(options) {
        const capacity = options.governor.capacity
        options.governor.capacity = question => {
          const answer = capacity(question)
          if (Array.isArray(answer)) for (const loan of answer) {
            decoders.add(loan)
            const release = loan.release.bind(loan)
            loan.release = () => { release(); decoders.delete(loan) }
          }
          return answer
        }
        // A sampled Progress can miss the last report before idle.
        const worker = startWorker(expiry ? { ...options, launch: { ...options.launch, progressUs: 0n } } : options)
        const observe = worker.observe.bind(worker)
        worker.observe = sample => {
          if (!serving) outside.push(sample)
          return observe(sample)
        }
        return worker
      },
      documentEvent(event) {
        events.push(event)
        if ('view' in event) serving = event.kind === 'serving'
        if (event.kind === 'failed' || event.kind === 'refused') failures.push(event)
        if (event.kind === 'Inspection' && !serving) outside.push(event)
        wake?.()
      },
      workerEvent(worker, event) {
        if (event.kind === 'Parked') parked.push(String(event.body.scope.revision))
        if (event.kind === 'Planned') plannedWidth = event.body.width
        if (event.kind === 'Picture') {
          const loan = { calls: 0, view: event.bytes, epoch: String(event.body.publication.epoch),
            audibleUs: event.body.observation?.audibleUs }
          loans.push(loan)
          const release = event.release
          event.release = () => { loan.calls++; release() }
        }
        if (event.kind === 'Progress') {
          expired ||= event.body.counters.scheduling.predictionExpiries > 0n
          resumed ||= event.body.counters.scheduling.predictionResumptions > 0n
        }
        if (event.kind === 'Failure') failures.push(event)
        if (event.kind === 'Settled') archives.set(worker, event.archive)
        wake?.()
      },
      log: { line(message) { lines.push(message) }, diagnostic() {}, failure() {} },
    })
    context.onTestFinished(() => {
      host.quit()
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    })
    async function until(condition: () => boolean) {
      while (!condition()) {
        expect(failures).toEqual([])
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    }
    function held() {
      for (const r of readers) {
        expect(r.calls, 'only the reader may return a live publication').toBe(0)
        expect(Buffer.compare(r.copy!, r.view!), 'wrote under a reader').toBe(0)
      }
    }
    function ack(index: number) {
      held()
      const [loan] = readers.splice(index, 1)
      host.acknowledge!(loan.id!)
      host.acknowledge!(loan.id!)
      expect(loan.calls).toBe(1)
      held()
    }
    function ended() {
      for (const loan of readers.splice(0)) {
        expect(loan.calls, 'view end returns an unanswered loan').toBe(1)
        host.acknowledge!(loan.id!)
      }
    }
    async function inspect(from: number) {
      await until(() => events.slice(from).some(e =>
        e.kind === (deliver ? 'Picture' : 'Inspection') && e.body.observation?.audibleUs === BigInt(position)))
      if (deliver) {
        const publication = events.slice(from).find(e => e.kind === 'Picture')
        if (publication?.kind !== 'Picture') throw Error('missing publication')
        expect(publication.body.observation).toMatchObject({ pageObservedUs: expect.any(BigInt), mainSendUs: expect.any(BigInt) })
        expect(publication.body.publication.positionUs).toBe(BigInt(position))
        expect(readers.length).toBeGreaterThan(0)
        held()
      }
    }
    function open() { script = new Script(structuredClone(p)); host.workspaceOpened() }
    function close() { serving = false; host.workspaceChanging(); ended(); script = null }
    function edit() { script!.edit(project => { rootComposition(project).width += 2 * (pick(4) + 1) }) }

    host.editorLoaded()
    open()
    await inspect(0)
    expect(decoders.size).toBeGreaterThan(0)
    expect(snapshot().preview).toEqual(before.preview)
    const servingLines = lines.filter(line => line.includes('"kind":"serving"'))
    expect(servingLines).toHaveLength(1)
    const report = JSON.parse(servingLines[0].slice('[native-video] '.length))
    expect(report.delivery).toBe('bytes')
    expect(report.sources).toEqual(expect.arrayContaining([first, other].map(mediaId =>
      expect.objectContaining({ mediaId, decodePath: { lane: 'sw' } }))))
    if (deliver) {
      const schedule = readerSchedule(seed, viewer.outputCount)
      const move = async () => {
        const from = events.length
        position = timeUsAtFrame(++frame, num, den)
        tick()
        await inspect(from)
      }
      while (readers.length < viewer.outputCount) await move()
      const batch = readers.slice()
      ack(schedule.first)
      await move()
      for (const i of schedule.late) ack(readers.indexOf(batch[i]))
      expect(readers).toContain(batch[schedule.last])
      host.editorGone()
      ended()
      const from = events.length
      host.editorLoaded()
      await inspect(from)
      host.acknowledge!(batch[schedule.last].id!)
      held()
    }
    const actions = ['edit', 'move', 'reload', 'late', 'never', 'change', 'close', 'move', 'burst']
    if (deliver) actions.push('condition', 'slow')
    while (actions.length) {
      const action = actions.splice(pick(actions.length), 1)[0]
      if (readers.length >= viewer.outputCount || (readers.length && pick(2))) ack(pick(readers.length))
      const from = events.length
      position = timeUsAtFrame(++frame, num, den)
      if (action === 'condition' || action === 'slow') {
        while (readers.length) ack(0)
        const last = events.findLast(e => e.kind === 'serving')!
        const view = String(last.view)
        const revision = String(last.revision)
        const slow = { view, revision, reason: slowReasons[pick(slowReasons.length)] }
        const deliveries = clears.length
        const receipts = parked.length
        if (action === 'slow') host.availability(slow)
        else {
          host.availability(pageConditions[pick(pageConditions.length)])
          host.availability('available')
          host.availability(pageConditions[pick(pageConditions.length)])
        }
        await until(() => parked.slice(receipts).includes(revision))
        await turn()
        expect(clears.slice(deliveries)).toEqual([0])
        expect(decoders.size).toBe(0)
        const publications = loans.length
        if (action === 'condition') {
          for (let i = pick(4) + 1; i > 0; i--) { edit(); await turn() }
          host.availability('available')
          host.availability('crop')
          host.availability('available')
        }
        expect(loans).toHaveLength(publications)
        expect(events.slice(from).map(e => e.kind).filter(k => k !== 'Settled')).toEqual(['parked'])
        edit()
        await inspect(from)
        expect(events.slice(from).filter(e => e.kind === 'staged')).toHaveLength(1)
        expect(plannedWidth).toBe(rootComposition(script!.project).width)
        const next = events.findLast(e => e.kind === 'serving')!
        expect(next.revision).toBeGreaterThan(last.revision)
        host.availability(slow)
        await turn()
        expect(events.slice(from).filter(e => e.kind === 'parked')).toHaveLength(1)
        expect(events.slice(from).filter(e => e.kind === 'resumed')).toHaveLength(1)
        expect(clears.slice(deliveries)).toEqual([0])
        continue
      }
      if (action === 'move') tick()
      if (action === 'edit') edit()
      if (action === 'burst') {
        edit()
        await until(() => events.slice(from).some(e => e.kind === 'staged'))
        edit()
      }
      if (action === 'reload') {
        serving = false
        host.editorGone()
        ended()
        edit()
        host.editorLoaded()
      }
      if (action === 'change' || action === 'close') {
        close()
        if (action === 'close') {
          await until(() => archives.size === children.length)
          expect(snapshot()).toEqual(before)
        }
        open()
      }
      if (action === 'late' || action === 'never') {
        probing = false
        probe = action
        edit()
        await until(() => probing)
        probe = 'answer'
        edit()
        await turn()
        late?.()
        late = undefined
      }
      await inspect(from)
    }
    if (expiry) {
      while (readers.length) ack(0)
      automatic = true
      position = 0
      // Prediction can expire before the first playing picture reaches main.
      const playing = tick(true)!
      const sent = reads
      await until(() => expired)
      expect(reads).toBe(sent)
      position = 1_500_000
      tick(true)
      await until(() => loans.at(-1)?.audibleUs === BigInt(position))
      expect(loans.at(-1)!.epoch).toBe(playing.epoch)
      await until(() => resumed)
    }
    if (pick(2)) edit()
    serving = false
    host.quit()
    ended()
    await until(() => archives.size === children.length)
    for (const loan of loans) expect(loan.calls, 'each worker publication returned once').toBe(1)
    expect(guarded).toEqual(new Set(children.map(child => child.pid)))
    expect(released).toEqual(guarded)
    expect(archives.size).toBe(children.length)
    for (const archive of archives.values()) {
      expect(archive.exit, archive.stderr).toEqual({ kind: 'clean', code: 0 })
      expect(archive.bye).toMatchObject({ fatal: null, reportingFailed: false })
    }
    expect(snapshot()).toEqual(before)
    const stopped = { events: events.length, launches: children.length, reads }
    open()
    host.editorLoaded()
    edit()
    await turn()
    expect({ events: events.length, launches: children.length, reads }).toEqual(stopped)
    expect(outside).toEqual([])
    expect(failures).toEqual([])
  })

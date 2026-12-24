import { expect, test, vi } from 'vitest'
import { encode } from '../wire'
import { Bank, bye, ceilings, Child, deadlines, launch, picture, rig, sample, scope, spec } from './testing/scripted'

test.each(['handshake', 'stage', 'park', 'shutdown', 'exit'] as const)('deadline %s then escalation', operation => {
  const r = rig()
  const { child, app, clock, bank } = r
  if (operation !== 'handshake') {
    if (operation === 'exit') r.hello()
    else if (operation === 'stage') r.quote()
    else r.serve()
  }
  if (operation === 'park') app.park()
  if (operation === 'shutdown' || operation === 'exit') app.shutdown('done')
  if (operation === 'exit') child.send('Bye', bye)
  const ms = deadlines[operation === 'stage' || operation === 'park' ? 'graph' : operation]
  clock.tick(ms - 1n)
  expect(r.failures()).toEqual([])
  expect(child.signals).toEqual([])
  clock.tick(1n)
  expect(r.failures()).toMatchObject([{ kind: 'deadline', operation }])
  expect(child.signals).toEqual(['SIGTERM'])
  r.unusable()
  child.send('Picture', picture)
  expect(r.pictures()).toEqual([])
  clock.tick(deadlines.exit - 1n)
  expect(child.signals).toEqual(['SIGTERM'])
  clock.tick(1n)
  expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(bank.counts()).toEqual(bank.loans.map(() => 0))
  child.exit(null, 'SIGKILL')
  expect(r.archive().diagnosis).toEqual(r.failures()[0])
  bank.check()
  expect(clock.pending.size).toBe(0)
})

test.each([
  [0, 'clean'], [2, 'setup'], [3, 'lost'], [4, 'protocol'], [5, 'stream'], [6, 'stuck'], [101, 'runtime'],
] as const)('status %s classified independently of EOF', (code, kind) => {
  const r = rig()
  r.hello()
  r.child.stdout.emit('end')
  r.child.exit(code)
  expect(r.archive()).toMatchObject({ exit: { kind, code }, diagnosis: { kind: 'boundary' } })
})

test.each(['bytes', 'shared-d3d11'] as const)('the launch and offer agree on %s', delivery => {
  const child = new Child()
  let args: readonly string[] = []
  const r = rig({ launch: { ...launch, delivery }, spawn: (_, argv) => { args = argv; return child } }, new Bank(), child)
  expect(args.filter(a => a === '--delivery')).toHaveLength(1)
  expect(args[args.indexOf('--delivery') + 1]).toBe(delivery)
  expect(args).not.toContain('--transport')
  r.hello()
  expect(child.of('Hello')[0].body.deliveries).toEqual([delivery])
  expect(r.failures()).toEqual([])
  child.exit(0)
})

test('signal, guard and release are tied to actual process lifetime', () => {
  const child = new Child()
  const guard = vi.fn()
  const release = vi.fn()
  const spawn = vi.fn(() => child)
  const r = rig({ guard, release, spawn, env: { EXAMPLE: '1' } }, new Bank(), child)
  expect(spawn).toHaveBeenCalledWith('worker', expect.arrayContaining(['--worker', String(launch.worker), '--progress-us', String(launch.progressUs)]),
    { env: { EXAMPLE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  r.hello()
  expect(guard).toHaveBeenCalledExactlyOnceWith(child.pid)
  expect(release).not.toHaveBeenCalled()
  child.exit(null, 'SIGABRT')
  expect(release).toHaveBeenCalledExactlyOnceWith(child.pid)
  expect(r.archive().exit).toEqual({ kind: 'signal', signal: 'SIGABRT' })
})

test.each(['throw', 'refuse', 'absent'])('guard %s leaves the worker usable without a release obligation', mode => {
  const guard = mode === 'absent' ? undefined : () => { if (mode === 'throw') throw Error('guard'); return false }
  const release = vi.fn()
  const r = rig({ guard, release })
  r.hello()
  expect(r.events.map(e => e.kind)).toEqual(guard ? ['GuardError', 'HelloAck'] : ['HelloAck'])
  expect(r.app.shutdown('done')).toBe(true)
  r.child.send('Bye', bye)
  r.child.exit()
  expect(r.child.signals).toEqual([])
  expect(release).not.toHaveBeenCalled()
  expect(r.archive().diagnosis).toBeUndefined()
})

test.each(['throw', 'refuse'])('release %s warns without changing a clean exit', mode => {
  const r = rig({ guard: () => true, release() { if (mode === 'throw') throw Error('release'); return false } })
  r.hello()
  r.app.shutdown('done')
  r.child.send('Bye', bye)
  r.child.exit()
  expect(r.events.filter(e => e.kind === 'GuardError').map(e => e.hook)).toEqual(['release'])
  expect(r.archive().exit).toEqual({ kind: 'clean', code: 0 })
  expect(r.archive().diagnosis).toBeUndefined()
})

test.each(['sync', 'async'])('spawn failure %s', when => {
  const child = new Child()
  const error = Error('missing')
  const r = rig({ spawn: () => { if (when === 'sync') throw error; return child } })
  if (when === 'async') {
    child.emit('error', error)
    child.emit('close', -1, null)
  }
  expect(r.archive().exit).toEqual({ kind: 'spawn', error })
  expect(r.clock.pending.size).toBe(0)
  r.unusable()
})

test('stderr drains long lines, split UTF8 and the last fragment with a bounded tail', () => {
  const lines: string[] = []
  const r = rig({ stderr: s => lines.push(s), tailBytes: 9n })
  const bytes = Buffer.from('a'.repeat(3 << 20) + '\r\n猫\nlast')
  r.child.stderr.write(bytes.subarray(0, -7))
  r.child.stderr.write(bytes.subarray(-7))
  r.serve()
  expect(r.events.at(-1)?.kind).toBe('Ready')
  r.child.exit()
  expect(lines.slice(-2)).toEqual(['猫', 'last'])
  expect(r.archive().stderr).toBe(bytes.subarray(-9).toString())
})

test('peer diagnosis never echoes and wins over secondary I/O', () => {
  const r = rig()
  r.serve()
  const body = { scope, message: 'bad', kind: 'graph' as const, offendingSerial: 2n }
  r.child.send('ProtocolError', body)
  r.child.stdin.emit('error', Error('pipe'))
  expect(r.child.of('ProtocolError')).toHaveLength(0)
  r.child.exit(4)
  expect(r.archive().diagnosis).toEqual({ kind: 'peer', body })
  r.bank.check()
})

test.each(['records', 'bytes'])('FIFO at the %s ceiling, fail on overflow', dimension => {
  const child = new Child()
  const bytes = encode('main', { kind: 'Observe', body: { scope, ...sample }, worker: launch.worker, serial: 4n, seen: 2n }, ceilings)
  const r = rig({ queue: { records: dimension === 'records' ? 2 : 10, bytes: BigInt(bytes.length * (dimension === 'bytes' ? 2 : 10)) } },
    new Bank(), child)
  r.serve()
  const write = child.stdin.write.bind(child.stdin)
  const stall = () => vi.spyOn(child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  stall()
  for (let sequence = 1n; sequence <= 3n; sequence++) expect(r.app.observe({ ...sample, sequence })).toBe(true)
  child.stdin.emit('drain')
  expect(child.of('Observe').map(h => h.body.sequence)).toEqual([1n, 2n, 3n])
  stall()
  for (let i = 0; i < 3; i++) expect(r.app.observe(sample)).toBe(true)
  expect(r.app.observe(sample)).toBe(false)
  expect(r.failures()).toMatchObject([{ kind: 'queue' }])
  expect(child.signals).toEqual(['SIGTERM'])
  r.unusable()
  expect(r.bank.counts()).toEqual([0, 0])
  child.exit(5)
  r.bank.check()
})

test('pre-handshake stages coalesce and shutdown is single-use', () => {
  const r = rig()
  r.app.stage(spec)
  r.app.stage({ ...spec, revision: 3n })
  expect(r.child.of('Stage')).toHaveLength(0)
  r.hello()
  expect(r.child.of('Stage').map(s => s.body.revision)).toEqual([3n])
  expect(r.app.shutdown('done')).toBe(true)
  r.unusable()
  expect(r.child.of('Shutdown')).toHaveLength(1)
})

test('a fatal Bye and last diagnostics can drain after process exit', () => {
  const r = rig()
  r.hello()
  r.app.shutdown('done')
  r.child.emit('exit', 0, null)
  const final = { ...bye, fatal: { internal: 'panic' as const }, reportingFailed: true }
  r.child.send('Bye', final)
  r.child.stderr.write('last')
  r.child.emit('close', 0, null)
  expect(r.archive()).toMatchObject({ exit: { kind: 'clean' }, bye: final, stderr: 'last' })
})

test('shutdown queued before negotiation is emitted exactly once', () => {
  const r = rig()
  r.app.stage(spec)
  expect(r.app.shutdown('done')).toBe(true)
  r.hello()
  expect(r.child.of('Shutdown')).toHaveLength(1)
  expect(r.child.of('Stage')).toHaveLength(0)
  r.child.send('Bye', bye)
  r.child.exit()
  expect(r.archive().diagnosis).toBeUndefined()
})

test('the overflowing stage is archived with its cause', () => {
  const child = new Child()
  const write = child.stdin.write.bind(child.stdin)
  vi.spyOn(child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  const r = rig({ queue: { records: 0, bytes: 0n } }, new Bank(), child)
  r.stage()
  child.exit(5)
  expect(r.archive().attempts).toMatchObject([{ complete: false, terminal: { kind: 'Failure', reason: { kind: 'queue' } } }])
})

test('failure leaves only the exit deadline with the scheduler', () => {
  const r = rig()
  r.quote()
  r.app.park()
  r.app.shutdown('done')
  r.clock.tick(1n)
  r.child.stdout.emit('error', Error('pipe'))
  expect([...r.clock.pending.values()]).toEqual([r.clock.now + deadlines.exit])
  r.child.exit(5)
  expect(r.clock.pending.size).toBe(0)
  r.bank.check()
})

test('stderr cuts long unterminated lines at complete UTF-8 characters and resumes after newline', () => {
  const lines: [string, boolean][] = []
  const r = rig({ tailBytes: 5n, stderr: (line, cut) => lines.push([line, cut]) })
  const cat = Buffer.from('猫')
  const stream = r.child.stderr
  stream.write('abc')
  stream.write(cat.subarray(0, 2))
  stream.write(cat.subarray(2))
  for (let i = 0; i < 32; i++) stream.write(Buffer.alloc(65536, 97))
  expect(lines).toEqual([['abc', true]])
  stream.write('\nxy')
  stream.write(cat.subarray(0, 1))
  stream.write(cat.subarray(1))
  stream.write('\r')
  stream.write('\nunter')
  stream.write('minated')
  r.child.exit()
  expect(lines).toEqual([['abc', true], ['xy猫', false], ['unter', true]])
  expect(r.archive().stderr).toBe('nated')
})

test('a refused Mach peer never stages or issues a grant and closes the channel on exit', () => {
  const child = new Child()
  const channel = { name: 'test.launch', accept: vi.fn(() => { throw Error('foreign peer') }), close: vi.fn() }
  const spawn = vi.fn((_file: string, _args: string[]) => child)
  const r = rig({ spawn, launch: { ...launch, delivery: 'shared-iosurface' }, rendezvous: channel }, new Bank(), child)
  const args = spawn.mock.calls[0][1]
  expect(args[args.indexOf('--rendezvous') + 1]).toBe(channel.name)
  expect(args[args.indexOf('--delivery') + 1]).toBe('shared-iosurface')
  expect(child.of('Hello')[0].body.deliveries).toEqual(['shared-iosurface'])
  r.app.stage(spec)
  r.hello()
  expect(channel.accept).toHaveBeenCalledExactlyOnceWith(child.pid)
  expect(r.failures()).toMatchObject([{ kind: 'host' }])
  expect(child.writes.map(h => h.kind)).toEqual(['Hello'])
  child.exit(2)
  expect(channel.close).toHaveBeenCalledOnce()
})

test('a fractional IOSurface count cannot send a partial reservation list', () => {
  const delivery = 'shared-iosurface'
  const bank = new Bank()
  const send = vi.fn()
  const r = rig({
    launch: { ...launch, delivery },
    rendezvous: { name: 'example', accept: vi.fn(), close: vi.fn() },
    governor: {
      plan(quote) {
        const grant = bank.plan(quote)
        return { ...grant, outputs: { kind: delivery, send, count: 1.5, lease: grant.outputs.lease } }
      },
      capacity: q => bank.capacity(q),
    },
  })
  r.quote()
  expect(send).not.toHaveBeenCalled()
  expect(r.child.of('DenyPlan')[0].body.detail).toContain('Output count')
  bank.check()
  r.child.exit(2)
})

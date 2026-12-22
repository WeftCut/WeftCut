import { PassThrough, Writable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { decode, encode, prefixSize } from './codec'
import { frame, launch, limits } from './testing/corpus'
import type { Intent, Scope } from './model'
import { connect } from './streams'

class Stalled extends Writable {
  readonly writes: Buffer[] = []
  private complete?: () => void

  constructor() { super({ highWaterMark: 1 }) }

  override _write(chunk: Buffer, _: BufferEncoding, done: () => void) {
    this.writes.push(chunk)
    this.complete = done
  }

  release() {
    const done = this.complete
    if (!done) throw new Error('No pending write')
    this.complete = undefined
    done()
  }
}

function pair() {
  const stdout = new PassThrough()
  const stdin = new Stalled()
  const hooks = { record: vi.fn(), fault: vi.fn(), end: vi.fn(), io: vi.fn() }
  const link = connect(stdout, stdin, launch, hooks)
  stdout.write(frame('helloAck.planes'))
  return { link, stdout, stdin, ...hooks }
}

const scope = { view: 7n, revision: 11n, session: 1n }
function observe(sequence: bigint, target: Scope = scope): Intent {
  return { kind: 'Observe', body: {
    scope: target, epoch: 1n, sequence, audibleUs: 0n, playing: false, pageObservedUs: null, mainSendUs: null,
  } }
}
const park = { kind: 'Park', body: { command: 1n, target: { scope } } } as const

test('stalled writes preserve every lifecycle record including observations and charge queued bytes only', () => {
  const { stdin, stdout, link, record } = pair()
  expect(stdin.writes).toEqual([frame('hello.viewer')])
  const expected: Buffer[] = []
  const send = (intent: Intent, seen: bigint) => {
    const serial = BigInt(expected.length + 1)
    expect(link.send(intent)).toBe(serial)
    expected.push(encode('main', { ...intent, worker: launch.worker, seen, serial }, limits))
  }
  send(park, 0n)
  stdout.write(frame('ready.bytes'))
  expect(record.mock.calls.map(([h]) => h.kind)).toEqual(['HelloAck', 'Ready'])
  for (let i = 1n; i <= 100n; i++) send(observe(i), 1n)
  send({ ...park, body: { ...park.body, command: 2n } }, 1n)
  send({ kind: 'Shutdown', body: { command: 3n, reason: 'done' } }, 1n)
  expect(stdin.writableLength).toBe(stdin.writes[0].length)
  expect(link.queuedRecords).toBe(expected.length)
  expect(link.queuedBytes).toBe(BigInt(Buffer.concat(expected).length))
  for (let i = 0; i < expected.length; i++) {
    stdin.release()
    expect(stdin.writes[i + 1].equals(expected[i]), `position ${i}`).toBe(true)
    expect(link.queuedRecords).toBe(expected.length - i - 1)
  }
  stdin.release()
  expect(link.queuedBytes).toBe(0n)
  expect(Buffer.concat(stdin.writes.slice(1)).equals(Buffer.concat(expected))).toBe(true)
})

test('the observation in flight is immutable and separate scopes keep separate positions', () => {
  const { stdin, link } = pair()
  stdin.release()
  link.send(observe(1n))
  const started = Buffer.from(stdin.writes[1])
  link.send(observe(2n))
  link.send(observe(3n, { ...scope, revision: 12n }))
  expect(stdin.writes[1].equals(started)).toBe(true)
  expect(link.queuedRecords).toBe(2)
  stdin.release()
  stdin.release()
  expect(stdin.writes.slice(1).map(bytes => decode('main', bytes, limits).header.body))
    .toEqual([observe(1n).body, observe(2n).body, observe(3n, { ...scope, revision: 12n }).body])
  stdin.release()
})

test('readable end reports each truncation phase independently of drain', async () => {
  const picture = frame('picture.bytes')
  for (const length of [0, 1, prefixSize + 1, picture.length - 1, picture.length]) {
    const { stdout, end } = pair()
    const ended = new Promise<void>(resolve => stdout.once('end', resolve))
    stdout.end(picture.subarray(0, length))
    await ended
    expect(end).toHaveBeenCalledExactlyOnceWith(length && length < picture.length ? 'truncated' : 'boundary')
  }
  const { link, stdout, end } = pair()
  link.send({ kind: 'Shutdown', body: { command: 81n, reason: 'complete' } })
  const ended = new Promise<void>(resolve => stdout.once('end', resolve))
  stdout.end(frame('bye.empty'))
  await ended
  expect(end).toHaveBeenCalledExactlyOnceWith('bye')
})

test('stream errors remain distinct from protocol errors and stop writes', () => {
  const { stdin, stdout, link, io, fault } = pair()
  const error = new Error('broken pipe')
  stdin.emit('error', error)
  stdout.write(frame('ready.bytes'))
  stdout.emit('error', new Error('secondary'))
  expect(io).toHaveBeenCalledExactlyOnceWith(error)
  expect(link.send(park)).toBeUndefined()
  expect(fault).not.toHaveBeenCalled()
})

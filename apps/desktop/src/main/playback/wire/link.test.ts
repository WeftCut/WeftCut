import { describe, expect, test, vi } from 'vitest'
import { decode, encode, prefixSize, WireError } from './codec'
import { conversation, frame, launch, limits, outsideProject } from './testing/corpus'
import { Link, type Launch } from './link'
import { kinds, type Body, type Intent, type Message, type Violation } from './model'

const ack = frame('helloAck.bytes')
const shutdown = { kind: 'Shutdown', body: { command: 81n, reason: 'complete' } } as const
const fault = { kind: 'Fault', body: { kind: 'host', origin: 'main', message: 'test', scope: null } } as const

function take(link: Link) {
  const bytes = link.take()
  if (!bytes) throw new Error('Expected an outgoing frame')
  return bytes
}

function stamp(link: Link) {
  const { header } = decode('main', take(link), limits)
  if (header.kind === 'Hello') throw new Error('Unexpected handshake')
  return header
}

function worker(name: string, serial: bigint, seen = 0n) {
  const { header, payload } = decode('worker', frame(name), limits)
  if (header.kind === 'HelloAck') throw new Error(name)
  return encode('worker', { ...header, serial, seen }, limits, payload)
}

test('the Rust conversation agrees on every delivery, byte, serial and acknowledgement', () => {
  const log: unknown[] = []
  const link = new Link(launch, {
    picture: (_, size) => Buffer.alloc(Number(size)),
    record(header, payload) { log.push({ header, payload }) },
    fault(error) { throw error },
  })
  for (const row of conversation) {
    if (row.from === 'worker') {
      link.push(row.frame)
      expect(log.splice(0), row.name).toEqual([decode('worker', row.frame, limits)])
    } else {
      const { header } = decode('main', row.frame, limits)
      if (header.kind !== 'Hello' && header.kind !== 'ProtocolError') {
        const { worker, serial, seen, ...intent } = header
        expect(link.send(intent)).toBe(serial)
      }
      const actual = take(link)
      expect(decode('main', actual, limits).header).toEqual(header)
      const compare = header.kind === 'Stage' ? outsideProject : (bytes: Buffer) => bytes
      expect(compare(actual), row.name).toEqual(compare(row.frame))
    }
  }
  expect(link.end()).toBe('bye')
})

test('seen includes the delivery in progress and excludes later records in the same chunk', () => {
  const link = new Link(launch, {
    record(header, _, sender) { if (header.kind !== 'HelloAck') sender.send(fault) },
    fault(error) { throw error },
  })
  take(link)
  link.push(ack)
  link.push(Buffer.concat([worker('ready.bytes', 1n), worker('ready.bytes', 2n)]))
  link.send(fault)
  expect([stamp(link).seen, stamp(link).seen, stamp(link).seen]).toEqual([1n, 2n, 2n])
})

test('seeing a parsed picture header or filling a partial payload does not acknowledge it', () => {
  const link = new Link(launch, {
    picture() { link.send(fault); return null },
    record(header, payload) {
      if (header.kind === 'Picture') {
        expect(payload).toBeNull()
        link.send(fault)
      }
    },
    fault(error) { throw error },
  })
  take(link)
  link.push(ack)
  link.push(worker('ready.bytes', 1n))
  link.send(fault)
  const picture = worker('picture.bytes', 2n)
  link.push(picture.subarray(0, -1))
  link.send(fault)
  link.push(picture.subarray(-1))
  expect(Array.from({ length: 4 }, () => stamp(link).seen)).toEqual([1n, 1n, 1n, 2n])
})

function session(settings: Launch = launch) {
  const record = vi.fn()
  const fault = vi.fn()
  const link = new Link(settings, { record, fault })
  take(link)
  return { record, fault, link }
}

test('a numbered record before agreement gets no diagnostic', () => {
  const { link, fault } = session()
  link.push(frame('ready.bytes'))
  expect(fault).toHaveBeenCalledWith(expect.objectContaining({ violation: 'handshake' }), undefined)
  expect(link.take()).toBeUndefined()
})

test('a negotiated violation stops delivery and offers exactly one matching report at the unused serial', () => {
  const wrong = Buffer.from(frame('ready.bytes'))
  wrong.writeUInt16LE(1, 6)
  const other = decode('worker', frame('ready.bytes'), limits).header
  for (const [violation, bad] of [
    ['serial', worker('ready.bytes', 3n)], ['serial', worker('ready.bytes', 1n)],
    ['seen', worker('ready.bytes', 2n)], ['seen', worker('ready.bytes', 2n, 2n)],
    ['direction', encode('main', { ...fault, worker: launch.worker, serial: 2n, seen: 1n }, limits)], ['handshake', ack], ['version', wrong],
    ['worker', encode('worker', { ...other, worker: 1n }, limits)],
    ['mode', worker('inspection.full', 2n, 1n)], ['graph', worker('bye.empty', 2n, 1n)],
  ] as const) {
    const { link, record, fault: failed } = session()
    link.push(ack)
    link.send(fault)
    take(link)
    link.push(worker('ready.bytes', 1n, 1n))
    record.mockClear()
    link.push(Buffer.concat([bad, worker('ready.bytes', 2n, 1n)]))
    link.push(worker('ready.bytes', 2n, 1n))
    expect(record.mock.calls.map(([h]) => h.kind)).toEqual([])
    expect(failed).toHaveBeenCalledTimes(1)
    const [error, report] = failed.mock.calls[0]
    expect(error).toMatchObject({ violation })
    expect(report()).toBe(true)
    expect(report()).toBe(false)
    expect(stamp(link)).toMatchObject({ kind: 'ProtocolError', serial: 2n, seen: 1n, body: { kind: violation } })
    expect(link.send(fault)).toBeUndefined()
    expect(link.take()).toBeUndefined()
  }
})

test('a controller ledger fault stops delivery and can report the unused serial', () => {
  const { link, fault, record } = session()
  link.push(ack)
  record.mockClear()
  const error = new WireError('binding', 'publication')
  link.fail(error)
  expect(fault).toHaveBeenCalledExactlyOnceWith(error, expect.any(Function))
  expect(fault.mock.calls[0][1]()).toBe(true)
  expect(stamp(link)).toMatchObject({ kind: 'ProtocolError', serial: 1n, seen: 0n, body: { kind: 'binding' } })
  link.push(frame('ready.bytes'))
  expect(record).not.toHaveBeenCalled()
})

test('EOF expires an unused diagnostic offer', () => {
  const { link, fault } = session()
  link.push(ack)
  link.fail(new WireError('binding', 'publication'))
  const report = fault.mock.calls[0][1]
  link.end()
  expect(report()).toBe(false)
  expect(link.queuedRecords).toBe(0)
  expect(link.queuedBytes).toBe(0n)
})

test('terminal records deliver once, reject trailing input and never elicit an echo', () => {
  for (const name of ['protocolError.Json', 'bye.empty']) {
    const { link, record, fault } = session()
    link.push(ack)
    if (name === 'bye.empty') {
      link.send(shutdown)
      take(link)
    }
    record.mockClear()
    link.push(Buffer.concat([worker(name, 1n), worker('ready.bytes', 2n)]))
    expect(record.mock.calls.map(([h]) => h.kind)).toEqual([name === 'bye.empty' ? 'Bye' : 'ProtocolError'])
    expect(fault).toHaveBeenCalledWith(expect.objectContaining({ violation: 'closed' }), undefined)
    expect(link.send(shutdown)).toBeUndefined()
    expect(link.take()).toBeUndefined()
  }
})

test('EOF distinguishes a clean Bye, missing Bye and truncation in each part', () => {
  const picture = frame('picture.bytes')
  for (const n of [0, 1, prefixSize, prefixSize + 1, picture.length - 1, picture.length]) {
    const { link } = session()
    link.push(ack)
    link.push(picture.subarray(0, n))
    expect(link.end()).toBe(n > 0 && n < picture.length ? 'truncated' : 'boundary')
    expect(link.send(shutdown)).toBeUndefined()
  }
})

test('a refused picture loan faults before delivery, including a ledger fault during the request', () => {
  for (const cause of ['binding', 'credits', 'payload']) {
    const record = vi.fn()
    const link = new Link(launch, {
      record, fault: vi.fn(),
      picture() {
        if (cause === 'binding') return new WireError('binding', 'publication')
        if (cause === 'payload') return new Uint8Array(0)
        link.fail(new WireError('credits', 'publication'))
        return null
      },
    })
    link.push(ack)
    record.mockClear()
    link.push(frame('picture.bytes'))
    expect(link.error?.violation).toBe(cause)
    expect(record).not.toHaveBeenCalled()
  }
})

function stage(padding = ''): Message<'Stage'> {
  const { header } = decode('main', frame('stage.empty'), limits)
  if (header.kind !== 'Stage') throw new Error('Expected stage')
  return { kind: 'Stage', body: { ...header.body, project: { padding } } }
}

const base = encode('main', { ...stage(), worker: launch.worker, serial: 1n, seen: 0n }, limits)
const room = limits.maxHeaderBytes - (base.length - prefixSize)
const refusals: {
  name: string
  phase?: 'handshake' | 'shutdown'
  intent: Intent
  violation: Violation
  path: string
}[] = [
  { name: 'before HelloAck', phase: 'handshake', intent: shutdown, violation: 'handshake', path: 'kind' },
  { name: 'invalid command', intent: { kind: 'Shutdown', body: { ...shutdown.body, command: -1n } },
    violation: 'json', path: 'command' },
  { name: 'oversized Stage', intent: stage('x'.repeat(room + 1)), violation: 'limit', path: 'headerBytes' },
  { name: 'second Shutdown', phase: 'shutdown', intent: shutdown, violation: 'graph', path: 'kind' },
  { name: 'Stage after Shutdown', phase: 'shutdown', intent: stage(), violation: 'graph', path: 'kind' },
]

test.each(refusals)('send refusal preserves the conversation for $name', ({ phase, intent, violation, path }) => {
  const { link, record, fault: failed } = session()
  if (phase !== 'handshake') link.push(ack)
  if (phase === 'shutdown') expect(link.send(shutdown)).toBe(1n)
  const before = [link.queuedRecords, link.queuedBytes, link.terminal, link.error]
  expect(() => link.send(intent)).toThrowError(new WireError(violation, path))
  expect([link.queuedRecords, link.queuedBytes, link.terminal, link.error]).toEqual(before)
  if (phase === 'handshake') link.push(ack)
  if (phase === 'shutdown') expect(stamp(link)).toMatchObject(shutdown)
  const next = phase === 'shutdown' ? 2n : 1n
  const valid = phase === 'shutdown' ? fault : stage('x'.repeat(room))
  expect(link.send(valid)).toBe(next)
  const bytes = take(link)
  if (valid.kind === 'Stage') expect(bytes.length - prefixSize).toBe(limits.maxHeaderBytes)
  expect(decode('main', bytes, limits).header).toMatchObject({ kind: valid.kind, serial: next, seen: 0n })
  record.mockClear()
  link.push(worker('ready.bytes', 1n, next))
  expect(record.mock.calls.map(([h]) => h.kind)).toEqual(['Ready'])
  expect(failed).not.toHaveBeenCalled()
})

test('Bye must echo the reason even for the right Shutdown command', () => {
  const { link, record, fault } = session()
  link.push(ack)
  record.mockClear()
  link.send({ kind: 'Shutdown', body: { ...shutdown.body, reason: 'another reason' } })
  link.push(frame('bye.empty'))
  expect(link.error).toMatchObject({ violation: 'graph', path: 'reason' })
  expect(record).not.toHaveBeenCalled()
  expect(fault).toHaveBeenCalledTimes(1)
})

test.each(['record', 'picture'])('link contains a thrown %s callback and closes without diagnosing the peer', callback => {
  for (const defect of [new Error('consumer failure'), new WireError('limit', 'headerBytes')]) {
    const failed = vi.fn()
    const log: string[] = []
    const link = new Link(launch, {
      fault: failed,
      picture() {
        log.push('picture')
        if (callback === 'picture') throw defect
        return null
      },
      record(header) {
        if (header.kind === 'HelloAck') return
        log.push(header.kind)
        if (callback === 'record') throw defect
      },
    })
    link.push(ack)
    const first = frame(callback === 'record' ? 'ready.bytes' : 'picture.bytes')
    const chunk = Buffer.concat([first, frame('ready.bytes').subarray(0, 5)])
    expect(() => link.push(chunk)).toThrow(defect)
    expect(link.terminal).toBe('callback')
    expect(link.send(shutdown)).toBeUndefined()
    expect(failed).not.toHaveBeenCalled()
    link.push(frame('ready.bytes').subarray(5))
    link.push(worker('ready.bytes', 2n))
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ violation: 'closed' }), undefined)
    expect(log).toEqual([callback === 'record' ? 'Ready' : 'picture'])
  }
})

const deliveries = kinds.HelloAck[2].delivery.units
const examples = {
  bytes: { stage: 'stage.first', planned: 'planned.first', grant: 'grant.bytes.full', picture: 'picture.bytes' },
  'shared-iosurface': { stage: 'stage.iosurface', planned: 'planned.iosurface', grant: 'grant.iosurface.full', picture: 'picture.iosurface' },
  'shared-d3d11': { stage: 'stage.nested', planned: 'planned.full', grant: 'grant.shared.full', picture: 'picture.shared' },
} satisfies Record<Launch['delivery'], Record<'stage' | 'planned' | 'grant' | 'picture', string>>

function agreement(settings: Launch, changes: Partial<Body<'HelloAck'>> = {}) {
  const { header } = decode('worker', ack, limits)
  if (header.kind !== 'HelloAck') throw new Error('Missing agreement')
  const { mode, delivery, limits: ceilings } = settings
  return encode('worker', { ...header, body: { ...header.body, mode, delivery, limits: ceilings, ...changes } }, ceilings)
}

describe.each(deliveries)('%s launch', delivery => {
  const settings = { ...launch, delivery }
  const example = examples[delivery]
  const others = deliveries.filter(t => t !== delivery)

  test('only the exact launch agreement opens the link', () => {
    const mismatches: Partial<Body<'HelloAck'>>[] = [
      { features: ['x'] }, { mode: 'inspection' }, { limits: { ...limits, maxPayloadBytes: 1n } },
      { limits: { ...limits, maxHeaderBytes: limits.maxHeaderBytes - 1 } },
      ...others.map(delivery => ({ delivery })),
    ]
    for (const mismatch of mismatches) {
      const { link, record, fault } = session(settings)
      link.push(agreement(settings, mismatch))
      expect(record).not.toHaveBeenCalled()
      expect(fault).toHaveBeenCalledWith(expect.any(WireError), undefined)
      if (mismatch.delivery) expect(link.error).toMatchObject({ violation: 'delivery', path: 'delivery' })
    }
  })

  test('inspection accepts the launched delivery', () => {
    const inspection: Launch = { ...settings, mode: 'inspection' }
    const { link, record, fault } = session(inspection)
    link.push(agreement(inspection))
    link.push(frame('inspection.full'))
    expect(record.mock.calls.map(([h]) => h.kind)).toEqual(['HelloAck', 'Inspection'])
    expect(fault).not.toHaveBeenCalled()
  })

  test('the scripted worker preserves serials, seen and picture ownership', () => {
    expect(example).toBeDefined()
    const ceilings = delivery === 'bytes' ? limits : { ...limits, maxPayloadBytes: 0n }
    const picture = vi.fn(() => null)
    const received: unknown[] = []
    const link = new Link({ ...settings, limits: ceilings }, {
      picture,
      record(header, payload, sender) {
        received.push({ header, payload })
        if (header.kind === 'Picture') {
          const { scope, publication: { epoch, outputSet, output, ticket } } = header.body
          sender.send({ kind: 'Release', body: { scope, epoch, outputSet, output, ticket } })
        }
      },
      fault: vi.fn(),
    })
    expect(decode('main', take(link), ceilings).header).toMatchObject({
      kind: 'Hello', body: { deliveries: [delivery], limits: ceilings, features: [] },
    })
    link.push(agreement({ ...settings, limits: ceilings }))
    expect(received.splice(0)).toMatchObject([{ header: { kind: 'HelloAck', body: { delivery } } }])

    function send(name: string, serial: bigint, seen: bigint) {
      const { header } = decode('main', frame(name), limits)
      if (header.kind === 'Hello' || header.kind === 'ProtocolError') throw new Error(name)
      const { worker, serial: original, seen: previous, ...intent } = header
      expect(link.send(intent)).toBe(serial)
      expect(stamp(link)).toEqual({ ...header, serial, seen })
    }

    function deliver(name: string, serial: bigint, seen: bigint) {
      const { header, payload } = decode('worker', frame(name), limits)
      if (header.kind === 'HelloAck') throw new Error(name)
      if (header.kind === 'Ready') header.body.delivery = delivery
      const expected = { ...header, serial, seen }
      link.push(encode('worker', expected, ceilings, payload))
      const declined = header.kind === 'Picture' && header.body.delivery === 'bytes'
      expect(received.splice(0)).toEqual([{ header: expected, payload: declined ? null : Buffer.alloc(0) }])
    }

    send(example.stage, 1n, 0n)
    deliver(example.planned, 1n, 1n)
    send(example.grant, 2n, 1n)
    deliver('ready.bytes', 2n, 2n)
    send('observe.max', 3n, 2n)
    deliver(example.picture, 3n, 3n)
    expect(picture).toHaveBeenCalledTimes(delivery === 'bytes' ? 1 : 0)
    expect(stamp(link)).toMatchObject({ kind: 'Release', serial: 4n, seen: 3n })
  })

  for (const other of others) {
    test(`refusing a ${other} Stage leaves the next position available`, () => {
      const { link, record, fault } = session(settings)
      link.push(agreement(settings))
      expect(link.terminal).toBeUndefined()
      record.mockClear()
      const intent = stage()
      intent.body.delivery = other
      expect(() => link.send(intent)).toThrowError(new WireError('delivery', 'delivery'))
      expect([link.queuedRecords, link.queuedBytes, link.terminal, link.error]).toEqual([0, 0n, undefined, undefined])
      intent.body.delivery = delivery
      expect(link.send(intent)).toBe(1n)
      expect(stamp(link)).toMatchObject({ ...intent, serial: 1n, seen: 0n })
      link.push(worker(example.planned, 1n, 1n))
      expect(record.mock.calls.map(([h]) => h.kind)).toEqual(['Planned'])
      expect(fault).not.toHaveBeenCalled()
    })

    test.each(['ready', 'planned', 'picture'] as const)(`rejects ${other} on %s`, kind => {
      const name = kind === 'ready' ? 'ready.bytes' : examples[other][kind]
      const { link, record } = session(settings)
      const { header, payload } = decode('worker', frame(name), limits)
      if (header.kind === 'HelloAck') throw new Error(name)
      if (header.kind === 'Ready') header.body.delivery = other
      link.push(agreement(settings))
      expect(link.terminal).toBeUndefined()
      record.mockClear()
      link.push(encode('worker', { ...header, serial: 1n, seen: 0n }, limits, payload))
      expect(link.error).toMatchObject({ violation: 'delivery', path: 'delivery' })
      expect(record).not.toHaveBeenCalled()
    })
  }
})

test('a premature Bye can be diagnosed before terminal dispatch', () => {
  const record = vi.fn()
  const link = new Link(launch, {
    checkBye: () => new WireError('graph', 'pending'),
    record,
    fault(_, report) { report?.() },
  })
  take(link)
  link.push(ack)
  link.send(shutdown)
  take(link)
  link.push(worker('bye.empty', 1n, 1n))
  expect(record).toHaveBeenCalledTimes(1)
  expect(stamp(link)).toMatchObject({ kind: 'ProtocolError', body: { kind: 'graph' } })
})

test('picture answers require an open address and a free upload slot', () => {
  const link = new Link(launch, { record() {}, fault(e) { throw e } })
  take(link)
  link.push(ack)
  const ask = (request: bigint) => encode('worker', {
    kind: 'PictureRequest', serial: request, seen: 0n, worker: launch.worker,
    body: { request, key: request, width: 1, height: 1, scope: { view: 1n, revision: 1n, session: 1n } },
  }, limits)
  const send = (request: bigint) => link.send({ kind: 'PictureAnswer', body: { request, width: 1, height: 1, reason: null } }, Buffer.alloc(4))
  expect(() => send(1n)).toThrowError(expect.objectContaining({ violation: 'answer' }))
  link.push(Buffer.concat([ask(1n), ask(2n), ask(3n)]))
  expect(send(1n)).toBe(1n)
  expect(() => send(1n)).toThrowError(expect.objectContaining({ violation: 'answer' }))
  expect(() => send(2n)).toThrowError(expect.objectContaining({ violation: 'payload' }))
  link.push(encode('worker', { worker: launch.worker, serial: 4n, seen: 0n, kind: 'Withdrawn',
    body: { request: 3n, scope: { view: 1n, revision: 1n, session: 1n }, kind: 'picture' } }, limits))
  expect(() => send(3n)).toThrowError(expect.objectContaining({ violation: 'answer' }))
  link.push(encode('worker', { worker: launch.worker, serial: 5n, seen: 1n, kind: 'PictureReceived', body: { request: 1n } }, limits))
  expect(send(2n)).toBe(2n)
})

test('a crossing upload keeps its slot while controls leave the link', () => {
  const { link, fault } = session()
  link.push(ack)
  link.push(worker('capacity.full', 1n))
  const scope = { view: 7n, revision: 11n, session: 1n }
  const extent = { width: 1, height: 1 }
  for (const request of [3n, 4n]) link.push(encode('worker', {
    kind: 'PictureRequest', serial: request - 1n, seen: 0n, worker: launch.worker,
    body: { ...extent, request, key: request, scope },
  }, limits))
  const send = (request: bigint) => link.send({ kind: 'PictureAnswer', body: { ...extent, request, reason: null } }, Buffer.alloc(4))
  send(3n)
  link.push(encode('worker', { worker: launch.worker, serial: 4n, seen: 0n, kind: 'Withdrawn',
    body: { scope, kind: 'picture', request: 3n } }, limits))
  for (const name of ['observe.max', 'park.scope', 'capacityAnswer.granted']) {
    const { header } = decode('main', frame(name), limits)
    if (header.kind !== 'Observe' && header.kind !== 'Park' && header.kind !== 'CapacityAnswer') throw Error(name)
    link.send(header)
  }
  expect(Array.from({ length: 4 }, () => stamp(link).kind)).toEqual(['PictureAnswer', 'Observe', 'Park', 'CapacityAnswer'])
  expect(() => send(4n)).toThrowError(expect.objectContaining({ violation: 'payload' }))
  link.push(encode('worker', { worker: launch.worker, serial: 5n, seen: 1n, kind: 'PictureReceived', body: { request: 3n } }, limits))
  send(4n)
  expect(stamp(link).body).toMatchObject({ request: 4n })
  expect(fault).not.toHaveBeenCalled()
})

test('a refusal neither occupies the upload slot nor releases a later upload', () => {
  const { link } = session()
  link.push(ack)
  const scope = { view: 7n, revision: 11n, session: 1n }
  const extent = { width: 1, height: 1 }
  for (const request of [1n, 2n, 3n]) link.push(encode('worker', {
    kind: 'PictureRequest', serial: request, seen: 0n, worker: launch.worker,
    body: { ...extent, request, key: request, scope },
  }, limits))
  const upload = (request: bigint) => link.send({ kind: 'PictureAnswer', body: { ...extent, request, reason: null } }, Buffer.alloc(4))
  link.send({ kind: 'PictureAnswer', body: { ...extent, request: 1n, reason: 'unavailable' } })
  expect(upload(2n)).toBe(2n)
  link.push(encode('worker', { worker: launch.worker, serial: 4n, seen: 1n, kind: 'PictureReceived', body: { request: 1n } }, limits))
  expect(() => upload(3n)).toThrowError(expect.objectContaining({ violation: 'payload' }))
  link.push(encode('worker', { worker: launch.worker, serial: 5n, seen: 2n, kind: 'PictureReceived', body: { request: 2n } }, limits))
  expect(upload(3n)).toBe(3n)
})

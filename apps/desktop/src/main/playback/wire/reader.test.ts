import { isDeepStrictEqual } from 'node:util'
import { expect, test, vi } from 'vitest'
import { decode, prefixSize, WireError } from './codec'
import { conversation, corpus, frame, limits } from './testing/corpus'
import type { Header } from './model'
import { Reader } from './reader'

function random(seed: number) {
  return (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
}

function allocate(_header: Header<'Picture'>, size: bigint) {
  return Buffer.alloc(Number(size))
}

test('every split reconstructs exactly one frame and every unfinished prefix, header or payload is partial', { timeout: 180000 }, () => {
  for (const { name, from, frame } of corpus) {
    const expected = decode(from, frame, limits)
    for (let split = 0; split <= frame.length; split++) {
      const received: unknown[] = []
      const reader = new Reader(from, limits, {
        picture: allocate,
        record(header, payload) { received.push({ header, payload }) },
      })
      reader.push(frame.subarray(0, split))
      if (reader.partial !== (split > 0 && split < frame.length) || (split < frame.length && received.length)) {
        throw new Error(`${name} boundary at ${split}`)
      }
      reader.push(frame.subarray(split))
      if (reader.partial || reader.error || !isDeepStrictEqual(received, [expected])) {
        throw new Error(`${name} split at ${split}: ${String(reader.error)}`)
      }
    }
  }
})

test('random chunks across conversation boundaries preserve each pipe in order', () => {
  const next = random(42)
  for (const from of ['main', 'worker'] as const) {
    const rows = conversation.filter(row => row.from === from)
    const bytes = Buffer.concat(rows.map(r => r.frame))
    const expected = rows.map(row => decode(from, row.frame, limits))
    for (let run = 0; run < 20; run++) {
      const received: unknown[] = []
      const reader = new Reader(from, limits, {
        picture: allocate, record(header, payload) { received.push({ header, payload }) },
      })
      for (let i = 0; i < bytes.length;) {
        const end = i + 1 + next(bytes.length)
        reader.push(bytes.subarray(i, end))
        i = end
      }
      expect(received).toEqual(expected)
      expect(reader.partial).toBe(false)
    }
  }
})

test('both ceilings and forbidden payloads fail at the prefix before body allocation', () => {
  const picture = frame('picture.bytes')
  for (const [bytes, path, size] of [
    [picture, 'headerBytes', limits.maxHeaderBytes + 1],
    [picture, 'payloadBytes', limits.maxPayloadBytes + 1n],
    [frame('ready.bytes'), 'payloadBytes', 1n],
  ] as const) {
    const prefix = Buffer.from(bytes.subarray(0, prefixSize))
    if (typeof size === 'number') prefix.writeUInt32LE(size, 12)
    else prefix.writeBigUInt64LE(size, 16)
    const hooks = { picture: vi.fn(allocate), record: vi.fn() }
    const reader = new Reader('worker', limits, hooks)
    const allocated = vi.spyOn(Buffer, 'alloc')
    reader.push(prefix)
    const calls = allocated.mock.calls.slice()
    allocated.mockRestore()
    expect(calls).toEqual([])
    expect(reader.error).toMatchObject({ path, violation: size === 1n ? 'payload' : 'limit' })
    expect(hooks.picture).not.toHaveBeenCalled()
    expect(hooks.record).not.toHaveBeenCalled()
  }
})

test('only header scratch is allocated and payload bytes go directly to the loan or are skipped', () => {
  const bytes = frame('picture.bytes')
  const expected = decode('worker', bytes, limits)
  const storage = new Uint8Array(expected.payload.length)
  const written = vi.spyOn(storage, 'set')
  const picture = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce(storage)
  const record = vi.fn()
  const reader = new Reader('worker', limits, { picture, record })
  const allocated = vi.spyOn(Buffer, 'alloc')
  const allocatedBytes = () => allocated.mock.calls.reduce((sum, [size]) => sum + size, 0)
  reader.push(bytes)
  const declined = allocatedBytes()
  allocated.mockClear()
  reader.push(bytes.subarray(0, -1))
  const beforeLast = storage.slice()
  reader.push(bytes.subarray(-1))
  const accepted = allocatedBytes()
  allocated.mockRestore()
  expect(Math.max(declined, accepted)).toBeLessThanOrEqual(bytes.readUInt32LE(12))
  expect(beforeLast.subarray(0, -1)).toEqual(new Uint8Array(expected.payload.subarray(0, -1)))
  expect(written.mock.calls.reduce((n, [bytes]) => n + bytes.length, 0)).toBe(expected.payload.length)
  expect(picture).toHaveBeenCalledWith(expected.header, BigInt(storage.length))
  expect(record.mock.calls[0]).toEqual([expected.header, null])
  expect(record.mock.calls[1][1]).toBe(storage)
  expect(storage).toEqual(new Uint8Array(expected.payload))
})

test('bad input latches one typed failure or waits, and only validated complete frames escape', { timeout: 180000 }, () => {
  const next = random(7)
  const noise = (size: number) => Buffer.from(Array.from({ length: size }, () => next(256)))
  function check(bytes: Buffer, from: 'main' | 'worker') {
    let offset = 0
    const reader = new Reader(from, limits, {
      picture: allocate,
      record(header, payload) {
        const length = prefixSize + bytes.readUInt32LE(offset + 12) + Number(bytes.readBigUInt64LE(offset + 16))
        const expected = decode(from, bytes.subarray(offset, offset + length), limits)
        if (!isDeepStrictEqual({ header, payload }, expected)) throw new Error('Unvalidated frame')
        offset += length
      },
    })
    reader.push(bytes)
    if (reader.error) {
      const first = reader.error
      if (!(first instanceof WireError)) throw new Error('Untyped failure')
      const before = offset
      reader.push(frame(from === 'main' ? 'shutdown.complete' : 'ready.bytes'))
      if (offset !== before || reader.error !== first) throw new Error('Read past terminal error')
    } else if (offset !== bytes.length && !reader.partial) throw new Error('Dropped trailing bytes')
  }
  for (const row of corpus) {
    for (let i = 0; i < prefixSize + 8; i++) {
      const damaged = Buffer.from(row.frame)
      damaged[i < prefixSize ? i : prefixSize + next(damaged.length - prefixSize)] ^= 255
      check(damaged, row.from)
    }
    check(Buffer.concat([row.frame, noise(prefixSize)]), row.from)
  }
  for (let i = 0; i < 500; i++) check(noise(next(256)), 'worker')
})

test('zero header length fails at the prefix without waiting for more bytes', () => {
  const prefix = Buffer.from(frame('ready.bytes').subarray(0, prefixSize))
  prefix.writeUInt32LE(0, 12)
  const reader = new Reader('worker', limits, { record: vi.fn() })
  reader.push(prefix)
  expect(reader.error).toMatchObject({ violation: 'json', path: 'header' })
})

test.each(['record', 'picture', 'check'])('reader contains a thrown %s callback and refuses the next chunk', callback => {
  for (const defect of [new Error('receiver failure'), new WireError('binding', 'publication')]) {
    const record = vi.fn()
    const reader = new Reader('worker', limits, {
      check() { if (callback === 'check') throw defect; return undefined },
      picture() { if (callback === 'picture') throw defect; return null },
      record() {
        record()
        if (callback === 'record') throw defect
      },
    })
    const next = frame('ready.bytes')
    const chunk = Buffer.concat([frame('picture.bytes'), next.subarray(0, 5)])
    expect(() => reader.push(chunk)).toThrow(defect)
    expect(reader.error).toBeUndefined()
    expect(reader.partial).toBe(false)
    reader.push(next.subarray(5))
    reader.push(next)
    expect(reader.error).toMatchObject({ violation: 'closed', path: 'record' })
    expect(record).toHaveBeenCalledTimes(callback === 'record' ? 1 : 0)
  }
})

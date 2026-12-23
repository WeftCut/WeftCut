import { expect, test, vi } from 'vitest'
import { encode, Reader } from '../wire'
import { frame, limits } from '../wire/testing/corpus'
import { ceilings, launch, picture, rig } from './testing/scripted'

test('pipe time spans the first prefix byte through the last loan write, even across a shared chunk', () => {
  vi.useFakeTimers()
  const onPictureRead = vi.fn()
  const host = rig({ launch: { ...launch, onPictureRead }, event(e) {
    if (e.kind === 'Picture') vi.advanceTimersByTime(7)
  } })
  host.serve()
  const { child, bank } = host
  function record(output: number) {
    const publication = { ...picture.publication, output, ticket: BigInt(output + 1) }
    return encode('worker', { kind: 'Picture', worker: launch.worker, serial: ++child.serial,
      seen: child.sent, body: { ...picture, publication } }, ceilings, Buffer.alloc(bank.views[output].length, output + 1))
  }
  const first = record(0)
  const second = record(1)
  const loan = bank.views[0]
  const write = loan.set.bind(loan)
  vi.spyOn(loan, 'set').mockImplementation((bytes, offset) => {
    write(bytes, offset)
    if (offset === loan.length - 1) vi.advanceTimersByTime(2)
  })
  child.stdout.write(first.subarray(0, 1))
  vi.advanceTimersByTime(3)
  child.stdout.write(first.subarray(1, -2))
  vi.advanceTimersByTime(4)
  const clock = vi.spyOn(performance, 'now')
  child.stdout.write(first.subarray(-2, -1))
  expect(clock).not.toHaveBeenCalled()
  expect(onPictureRead).not.toHaveBeenCalled()
  vi.advanceTimersByTime(5)
  child.stdout.write(Buffer.concat([first.subarray(-1), second.subarray(0, 1)]))
  vi.advanceTimersByTime(6)
  child.stdout.write(second.subarray(1))
  expect(host.failures()).toEqual([])
  const rows = host.pictures()
  expect(onPictureRead.mock.calls).toStrictEqual([
    [rows[0].body.publication, 3 + 4 + 5 + 2],
    [rows[1].body.publication, 2 + 7 + 6],
  ])
  for (const [i, row] of rows.entries()) {
    expect(onPictureRead.mock.calls[i][0]).toBe(row.body.publication)
    expect(row.bytes).toBe(bank.views[i])
    expect(row.bytes!.every(byte => byte === i + 1)).toBe(true)
  }
})

test('a reader without a probe takes no clock readings or extra record arguments', () => {
  vi.useFakeTimers()
  const record = vi.fn()
  const reader = new Reader('worker', limits, { picture: (_, n) => new Uint8Array(Number(n)), record })
  const now = vi.spyOn(performance, 'now')
  const bytes = frame('picture.bytes')
  reader.push(bytes)
  expect(now).not.toHaveBeenCalled()
  expect(reader).not.toHaveProperty('firstChunkMs')
  expect(record.mock.calls[0]).toHaveLength(2)
  const [header, payload] = record.mock.calls[0]
  expect(encode('worker', header, limits, payload)).toEqual(bytes)
})

test('only completed loans contribute pipe times, including a same-chunk zero', () => {
  vi.useFakeTimers()
  const reader = new Reader('worker', limits, {
    picture: vi.fn((_, n: bigint) => new Uint8Array(Number(n)) as Uint8Array | null).mockReturnValueOnce(null),
    record: vi.fn(),
  })
  const read = vi.fn()
  reader.onPictureRead = read
  const bytes = frame('picture.bytes')
  reader.push(Buffer.concat([frame('ready.bytes'), bytes, bytes, bytes.subarray(0, -1)]))
  expect(read.mock.calls).toEqual([[expect.any(Object), 0]])
})

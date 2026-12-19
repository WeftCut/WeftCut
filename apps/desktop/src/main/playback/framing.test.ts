import { expect, it, vi } from 'vitest'
import { viewerMessages } from './framing'

it('keeps binary pixels separate from adjacent control events at every pipe boundary', () => {
  const picture = { type: 'picture', bytes: 4, ticket: 2, slot: 1 }
  const next = { type: 'retired', slots: [1] }
  const rgba = new Uint8Array([10, 0, 255, 123])
  const packet = Buffer.concat([Buffer.from(JSON.stringify(picture) + '\n'), rgba,
    Buffer.from(JSON.stringify(next) + '\n')])
  for (let split = 0; split <= packet.length; split++) {
    const receive = vi.fn()
    const feed = viewerMessages(() => 4, receive)
    feed(packet.subarray(0, split))
    feed(packet.subarray(split))
    expect(receive.mock.calls).toEqual([[picture, rgba], [next]])
  }
})

it('requires a payload of exactly the admitted size and forbids payloads for shared slots', () => {
  for (const [target, bytes] of [[4, undefined], [4, 8], [undefined, 4]] as const) {
    const receive = vi.fn()
    const feed = viewerMessages(() => target, receive)
    expect(() => feed(Buffer.from(JSON.stringify({ type: 'picture', bytes }) + '\n'))).toThrow(/target/)
    expect(receive).not.toHaveBeenCalled()
  }
})

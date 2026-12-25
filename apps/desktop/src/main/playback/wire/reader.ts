import { prefixSize, readHeader, readPrefix, WireError, type Prefix } from './codec'
import type { Body, Endpoint, From, Header, Limits } from './model'

const empty = Buffer.alloc(0)

// Receiver exceptions must escape push, even when a callback throws a WireError.
function parse<T>(read: () => T): T | WireError {
  try { return read() }
  catch (error) {
    if (error instanceof WireError) return error
    throw error
  }
}

interface Receiver<K extends From<Endpoint>> {
  check?(header: Header<K>, size: bigint): WireError | undefined
  picture?(header: Header<'Picture'>, size: bigint): Uint8Array | null | WireError
  /** Return false on terminal delivery. Trailing bytes then fault even within this chunk. */
  record(header: Header<K>, payload: Uint8Array | null): void | false
}

type Part<K extends From<Endpoint>> =
  | { type: 'prefix' }
  | { type: 'header', prefix: Prefix<K>, bytes: Buffer }
  | { type: 'payload', header: Header<K>, target: Uint8Array | null, remaining: bigint }
  | { type: 'stopped' }

/** Feed one pipe synchronously. Only a checked prefix can allocate header scratch.
 * The consumer may decline pixels while still receiving the publication. */
export class Reader<E extends Endpoint> {
  declare onPictureRead?: (publication: Body<'Picture'>['publication'], ms: number) => void
  declare private firstChunkMs: number
  private readonly prefix = Buffer.alloc(prefixSize)
  private part: Part<From<E>> = { type: 'prefix' }
  private offset = 0
  private failure?: WireError

  constructor(private readonly from: E, private readonly limits: Limits, private readonly receiver: Receiver<From<E>>) {}

  get error() { return this.failure }
  get partial() { return this.part.type !== 'stopped' && (this.part.type !== 'prefix' || this.offset !== 0) }

  push(chunk: Uint8Array): void {
    if (this.failure) return
    try {
      // A chunk can finish one record and start another. Its arrival precedes
      // both callbacks. Interior payload chunks need no clock read.
      const arrival = this.onPictureRead && (this.part.type !== 'payload' || this.part.remaining < chunk.length)
        ? performance.now() : undefined
      let i = 0
      while (i < chunk.length) {
        const part = this.part
        if (part.type === 'stopped') return this.stop(new WireError('closed', 'record'))
        if (part.type === 'payload') {
          const n = Number(part.remaining < BigInt(chunk.length - i) ? part.remaining : BigInt(chunk.length - i))
          if (part.target) part.target.set(chunk.subarray(i, i + n), part.target.length - Number(part.remaining))
          part.remaining -= BigInt(n)
          i += n
          if (part.remaining === 0n) {
            if (this.onPictureRead && part.target && 'publication' in part.header.body) {
              this.onPictureRead(part.header.body.publication, performance.now() - this.firstChunkMs)
            }
            this.complete(part.header, part.target)
          }
          continue
        }
        if (arrival !== undefined && part.type === 'prefix' && this.offset === 0) this.firstChunkMs = arrival
        const dest = part.type === 'prefix' ? this.prefix : part.bytes
        const n = Math.min(dest.length - this.offset, chunk.length - i)
        dest.set(chunk.subarray(i, i + n), this.offset)
        this.offset += n
        i += n
        if (this.offset !== dest.length) return
        this.offset = 0
        if (part.type === 'prefix') {
          const prefix = parse(() => readPrefix(this.from, this.prefix, this.limits))
          if (prefix instanceof WireError) return this.stop(prefix)
          if (!prefix.headerBytes) return this.stop(new WireError('json', 'header'))
          this.part = { type: 'header', prefix, bytes: Buffer.alloc(prefix.headerBytes) }
        } else {
          const header = parse(() => readHeader(part.prefix, dest))
          if (header instanceof WireError) return this.stop(header)
          const size = part.prefix.payloadBytes
          const error = this.receiver.check?.(header, size)
          if (error) return this.stop(error)
          if (size > 0n) {
            const target = this.storage(header, size)
            if (target instanceof WireError) return this.stop(target)
            this.part = { type: 'payload', header, target, remaining: size }
          } else this.complete(header, empty)
        }
      }
    } catch (error) {
      this.part = { type: 'stopped' }
      throw error
    }
  }

  private stop(error: WireError) {
    this.failure = error
    this.part = { type: 'stopped' }
  }

  private storage(header: Header, size: bigint) {
    if (header.kind === 'PictureAnswer') return Buffer.alloc(Number(size))
    if (header.kind !== 'Picture') return new WireError('payload', 'payloadBytes')
    const target = this.receiver.picture?.(header, size) ?? null
    if (target instanceof WireError) return target
    if (target && BigInt(target.byteLength) !== size) return new WireError('payload', 'payloadBytes')
    return target
  }

  private complete(header: Header<From<E>>, payload: Uint8Array | null) {
    this.part = { type: 'prefix' }
    if (this.receiver.record(header, payload) === false) this.part = { type: 'stopped' }
  }
}

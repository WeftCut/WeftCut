import { encode, version, WireError } from './codec'
import type { Body, From, Header, Intent } from './model'
import { Reader } from './reader'

export type Launch = Pick<Header<'HelloAck'>, 'worker'> & Pick<Body<'HelloAck'>, 'mode' | 'transport' | 'limits'>
  & Pick<Reader<'worker'>, 'onPictureRead'>
export type WorkerHeader = Header<From<'worker'>>
export type End = 'bye' | 'boundary' | 'truncated'
export interface Consumer {
  /** Let the controller check retirement obligations before Bye closes the link. */
  checkBye?(header: Header<'Bye'>): WireError | undefined
  /** Lend exact storage until delivery, or return null to drain a byte picture.
   * Check admission here. This callback precedes acknowledgement. */
  picture?(header: Header<'Picture'>, size: bigint): Uint8Array | null | WireError
  /** Apply ledger changes synchronously. Sends here already acknowledge this record. */
  record(header: WorkerHeader, payload: Uint8Array | null, link: Link): void
  /** Only a negotiated local fault offers a one-shot diagnostic send. */
  fault(error: WireError, report: (() => boolean) | undefined): void
}

const pictureKind: Record<Launch['transport'], Body<'Picture'>['payloadKind']> = {
  planes: 'bytes',
  'shared-d3d11': 'shared',
}

function agreement(launch: Launch, ack: Body<'HelloAck'>) {
  // Launch::offer and main use identical 1.0 ceilings, so negotiate's minima
  // are the launch values. Hello offers only the launched transport.
  if (ack.mode !== launch.mode) return new WireError('mode', 'mode')
  if (ack.features.length) return new WireError('feature', 'features')
  if (ack.transport !== launch.transport) return new WireError('transport', 'transport')
  for (const key of ['maxHeaderBytes', 'maxPayloadBytes'] as const) {
    if (ack.limits[key] !== launch.limits[key]) return new WireError('handshake', 'limits.' + key)
  }
}

/** One application endpoint. Hello is the first queued record. */
export class Link {
  private readonly reader: Reader<'worker'>
  private readonly launch: Launch
  private readonly queue = new Map<bigint, Buffer>()
  private bytes = 0n
  private nextWrite = 0n
  private live = false
  private sent = 0n
  private delivered = 0n
  private acknowledged = 0n
  private shutdown?: Body<'Shutdown'>
  private stopped?: 'protocolError' | 'fault' | 'io' | 'callback' | End
  private failure?: WireError
  private eof?: End

  constructor(launch: Launch, private readonly consumer: Consumer, private readonly queued?: () => void) {
    this.launch = { ...launch, limits: { ...launch.limits } }
    const { worker, limits, mode, transport } = this.launch
    this.append(0n, encode('main', {
      kind: 'Hello', worker, body: { ...version, limits, mode, transports: [transport], features: [] },
    }, limits))
    this.reader = new Reader('worker', limits, {
      check: header => this.check(header),
      picture: (header, size) => {
        const target = consumer.picture?.(header, size)
        return this.failure ?? target ?? null
      },
      record: (header, payload) => {
        if (header.kind === 'HelloAck') this.live = true
        else {
          this.delivered = header.serial
          this.acknowledged = header.seen
          if (header.kind === 'Bye') this.stopped = 'bye'
          if (header.kind === 'ProtocolError') this.stopped = 'protocolError'
        }
        consumer.record(header, payload, this)
        if (this.stopped) return false
      },
    })
    if (launch.onPictureRead) this.reader.onPictureRead = launch.onPictureRead
  }

  get terminal() { return this.stopped }
  get error() { return this.failure }

  private check(header: WorkerHeader): WireError | undefined {
    if (header.worker !== this.launch.worker) return new WireError('worker', 'worker')
    if (header.kind === 'HelloAck') {
      return this.live ? new WireError('handshake', 'kind') : agreement(this.launch, header.body)
    }
    if (!this.live) return new WireError('handshake', 'kind')
    if (header.serial !== this.delivered + 1n) return new WireError('serial', 'serial')
    if (header.seen < this.acknowledged || header.seen > this.sent) return new WireError('seen', 'seen')
    if ((header.kind === 'Inspection' && this.launch.mode !== 'inspection')
      || (header.kind === 'Picture' && this.launch.mode !== 'viewer')) return new WireError('mode', 'kind')
    if (header.kind === 'Picture' && header.body.payloadKind !== pictureKind[this.launch.transport]) {
      return new WireError('transport', 'payloadKind')
    }
    if ((header.kind === 'Ready' || header.kind === 'Planned') && header.body.transport !== this.launch.transport) {
      return new WireError('transport', 'transport')
    }
    if (header.kind === 'Bye') {
      if (this.shutdown?.command !== header.body.command) return new WireError('graph', 'command')
      if (this.shutdown.reason !== header.body.reason) return new WireError('graph', 'reason')
      return this.consumer.checkBye?.(header)
    }
  }

  push(chunk: Uint8Array): void {
    if (this.failure || !chunk.length) return
    if (this.stopped) return this.fail(new WireError('closed', 'record'))
    try { this.reader.push(chunk) }
    catch (error) {
      this.stopped ??= 'callback'
      throw error
    }
    if (this.reader.error) this.fail(this.reader.error)
  }

  /** Return the accepted serial, or undefined after termination.
   * A refusal throws WireError before committing the queue position. */
  send(intent: Intent): bigint | undefined {
    if (this.stopped) return undefined
    if (!this.live) throw new WireError('handshake', 'kind')
    if (this.shutdown && (intent.kind === 'Stage' || intent.kind === 'Shutdown')) throw new WireError('graph', 'kind')
    if (intent.kind === 'Stage' && intent.body.transport !== this.launch.transport) throw new WireError('transport', 'transport')
    const serial = this.enqueue(intent)
    if (intent.kind === 'Shutdown') this.shutdown = { ...intent.body }
    this.queued?.()
    return serial
  }

  private enqueue(intent: Intent | { kind: 'ProtocolError', body: Body<'ProtocolError'> }) {
    const serial = this.sent + 1n
    if (serial >= 1n << 64n) throw new WireError('serial', 'serial')
    const header = { ...intent, worker: this.launch.worker, serial, seen: this.delivered }
    this.append(serial, encode('main', header, this.launch.limits))
    this.sent = serial
    return serial
  }

  /** A ledger violation detected by the controller follows the same terminal path. */
  fail(error: WireError): void {
    if (this.failure) return
    this.failure = error
    const negotiated = this.live && !this.stopped
    this.stopped ??= 'fault'
    let offered = true
    const report = () => {
      if (!offered || this.eof) return false
      offered = false
      try {
        this.enqueue({ kind: 'ProtocolError', body: {
          kind: error.violation, message: error.message, offendingSerial: null, scope: null,
        } })
        this.queued?.()
        return true
      } catch (cause) {
        if (!(cause instanceof WireError)) throw cause
        return false
      }
    }
    this.consumer.fault(error, negotiated ? report : undefined)
  }

  private append(position: bigint, bytes: Buffer) {
    this.queue.set(position, bytes)
    this.bytes += BigInt(bytes.length)
  }

  get queuedRecords() { return this.queue.size }
  get queuedBytes() { return this.bytes }

  /** Transfer the next complete record to the writer. Queue charges end here. */
  take() {
    const bytes = this.queue.get(this.nextWrite)
    if (bytes) {
      this.queue.delete(this.nextWrite++)
      this.bytes -= BigInt(bytes.length)
    }
    return bytes
  }

  /** A broken pipe cannot carry a protocol diagnosis. */
  disconnect() { this.stopped ??= 'io' }

  end(): End {
    this.eof ??= this.reader.partial ? 'truncated' : this.stopped === 'bye' ? 'bye' : 'boundary'
    this.stopped ??= this.eof
    return this.eof
  }
}

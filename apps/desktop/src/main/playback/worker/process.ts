import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { connect, WireError, type Body, type Link } from '../wire'
import type { Child, Exit, Failed, Failure, Host, Launch, Worker } from './contract'
import { Ledger } from './ledger'

function args(l: Launch, rendezvous?: Host['rendezvous']) {
  const options = {
    worker: l.worker, mode: l.mode, delivery: l.delivery,
    ...(rendezvous && { rendezvous: rendezvous.name }),
    'max-header-bytes': l.maxHeaderBytes, 'max-payload-bytes': l.maxPayloadBytes,
    'store-bytes': l.storeBytes ?? 0n, lifecycle: l.lifecycle, progress: l.progress, pictures: l.pictures, 'picture-bytes': l.pictureBytes,
    'progress-us': l.progressUs, 'retirement-ms': l.retirementMs, 'software-threads': l.softwareThreads,
    'seek-seed-us': l.seekSeedUs, 'seek-min-us': l.seekMinUs, 'seek-max-us': l.seekMaxUs,
    'seek-history-weight': l.seekHistoryWeight,
  }
  return Object.entries(options).flatMap(([key, value]) => ['--' + key, String(value)])
}

const statuses = ['clean', 'runtime', 'setup', 'lost', 'protocol', 'stream', 'stuck'] as const
function classify(code: number | null, signal: NodeJS.Signals | null): Exit {
  if (signal) return { kind: 'signal', signal }
  const status = code ?? -1
  return { kind: statuses[status] ?? 'runtime', code: status }
}

function errorOf(e: unknown) { return e instanceof Error ? e : new Error(String(e)) }

function diagnostics(host: Host) {
  const keep = Number(host.tailBytes)
  let tail = Buffer.alloc(0)
  let prefix = Buffer.alloc(0)
  let pendingCR = false
  let skipping = false

  function emit(truncated: boolean) {
    // A cut can split a UTF-8 code point. Leave that suffix in the decoder.
    const text = truncated ? new StringDecoder().write(prefix) : prefix.toString()
    prefix = Buffer.alloc(0)
    try { host.stderr(text, truncated) } catch { /* A logging failure must never block the pipe. */ }
  }

  function append(bytes: Buffer) {
    if (skipping || !bytes.length) return
    const room = keep - prefix.length
    prefix = Buffer.concat([prefix, bytes.subarray(0, room)])
    if (bytes.length > room) {
      emit(true)
      skipping = true
    }
  }

  return {
    write(bytes: Buffer) {
      tail = bytes.length >= keep ? Buffer.from(bytes.subarray(bytes.length - keep))
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + bytes.length - keep)), bytes])
      let start = 0
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start)
        const end = newline < 0 ? bytes.length : newline
        if (pendingCR && start !== end) append(Buffer.from('\r'))
        const cr = end > start && bytes[end - 1] === 13
        append(bytes.subarray(start, cr ? end - 1 : end))
        pendingCR = cr && newline < 0
        if (newline < 0) break
        if (!skipping) emit(false)
        skipping = false
        start = newline + 1
      }
    },
    finish() {
      if (pendingCR) append(Buffer.from('\r'))
      if (prefix.length) emit(false)
      return tail.toString()
    },
  }
}

type Operation = Extract<Failure, { kind: 'deadline' }>['operation']

export function startWorker(host: Host): Worker {
  const { launch } = host
  const limits = { maxHeaderBytes: Number(launch.maxHeaderBytes), maxPayloadBytes: launch.maxPayloadBytes }
  const log = diagnostics(host)
  const timers = new Set<() => void>()
  let child: Child | undefined
  let link: Link | undefined
  let pid: number | undefined
  let guarded = false
  let diagnosis: Failure | undefined
  let bye: Body<'Bye'> | undefined
  let exit: Exit | undefined
  let settled = false

  function cancelAll() {
    for (const cancel of timers) cancel()
    timers.clear()
  }

  function signal(name: NodeJS.Signals) {
    try { child?.kill(name) } catch { /* Only exit proves the child is gone. */ }
  }

  function watch(operation: Operation, command?: bigint) {
    if (exit || diagnosis) return () => {}
    const duration = host.deadlines[operation === 'stage' || operation === 'park' || operation === 'picture' ? 'graph' : operation]
    const cancel = host.after(duration, () => {
      if (timers.delete(cancel)) fail({ kind: 'deadline', operation, command })
    })
    timers.add(cancel)
    return () => { if (timers.delete(cancel)) cancel() }
  }

  function fail(reason: Failure, report?: () => boolean) {
    if (diagnosis || settled) return
    diagnosis = reason
    cancelAll()
    const event: Failed = { kind: 'Failure', reason }
    ledger.failed(event)
    report?.()
    link?.disconnect()
    if (!exit) {
      timers.add(host.after(host.deadlines.exit, () => { if (!exit) signal('SIGKILL') }))
      signal('SIGTERM')
    }
    host.event(event)
  }

  const ledger = new Ledger(host, {
    watch,
    get uploading() { return link?.uploading ?? false },
    usable: () => !diagnosis && !bye && !exit,
    send(intent, payload) {
      if (!link || diagnosis || exit) return
      if (host.sampleOnBackpressure && intent.kind === 'Observe' && (link.queuedRecords || child?.stdin.writableNeedDrain)) return
      try {
        const serial = link.send(intent, payload)
        const upload = link.queuedSupplyBytes
        const records = link.queuedRecords - Number(upload > 0n)
        const bytes = link.queuedBytes - upload
        if (records > host.queue.records || bytes > host.queue.bytes) fail({ kind: 'queue', records, bytes })
        return serial
      } catch (error) {
        if (error instanceof WireError && intent.kind === 'Stage') throw error
        fail({ kind: 'send', error: errorOf(error) })
      }
    },
  })

  function hook(name: 'guard' | 'release') {
    if (!pid || !host[name]) return false
    try {
      if (host[name](pid) === false) throw Error(name + ' refused')
      return true
    } catch (e) {
      host.event({ kind: 'GuardError', hook: name, error: errorOf(e) })
      return false
    }
  }

  function gone(result: Exit) {
    if (exit) return
    exit = result
    ledger.cancelPictures()
    host.rendezvous?.close()
    cancelAll()
    if (guarded) hook('release')
  }

  function finish(result: Exit) {
    if (settled) return
    gone(result)
    if (!bye && !diagnosis) fail({ kind: 'boundary' })
    settled = true
    const stderr = log.finish()
    const retained = ledger.dispose()
    host.event({ kind: 'Exit', exit: result })
    host.event({ kind: 'Settled', archive: { exit: result, bye, diagnosis, stderr, attempts: ledger.attempts, retained } })
  }

  function spawnFailure(error: Error) {
    const result = { kind: 'spawn', error } as const
    gone(result)
    fail(result)
    finish(result)
  }

  const handshake = watch('handshake')
  try {
    child = (host.spawn ?? spawn)(host.binary, args(launch, host.rendezvous), { env: host.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  } catch (e) {
    spawnFailure(errorOf(e))
    return ledger
  }
  const process = child
  process.once('spawn', () => {
    pid = process.pid
    guarded = hook('guard')
  })
  process.on('error', error => {
    if (!pid && !exit) spawnFailure(error)
    else fail({ kind: 'io', error })
  })
  // Node may signal exit before the final stdout and stderr chunks.
  process.once('exit', (code, signal) => gone(classify(code, signal)))
  process.once('close', (code, signal) => finish(exit ?? classify(code, signal)))
  process.stderr.on('data', log.write)
  process.stderr.on('error', error => fail({ kind: 'io', error }))
  try {
    link = connect(process.stdout, process.stdin, { ...launch, limits }, {
      checkBye: () => ledger.checkBye(),
      picture(header, size) {
        try { return ledger.picture(header, size) }
        catch (e) { return e instanceof WireError ? e : new WireError('binding', 'storage') }
      },
      record(h, payload, sender) {
        if (diagnosis || settled) return
        try {
          if (h.kind === 'HelloAck') {
            if (host.rendezvous) {
              if (!pid) throw Error('missing IOSurface peer')
              host.rendezvous.accept(pid)
            }
            handshake()
          }
          if (h.kind === 'ProtocolError') return fail({ kind: 'peer', body: h.body })
          if (h.kind === 'Bye') {
            bye = h.body
            cancelAll()
            watch('exit')
            host.event({ kind: 'Bye', body: bye })
            return
          }
          ledger.record(h, payload)
        } catch (e) {
          if (e instanceof WireError) sender.fail(e)
          else fail({ kind: 'host', error: errorOf(e) })
        }
      },
      fault(error, report) { fail({ kind: 'protocol', error }, report) },
      io(error) { fail({ kind: 'io', error }) },
      end(kind) { if (kind !== 'bye') fail({ kind }) },
    })
  } catch (e) {
    process.stdout.resume()
    process.stdin.on('error', () => {})
    fail({ kind: 'send', error: errorOf(e) })
  }
  return ledger
}

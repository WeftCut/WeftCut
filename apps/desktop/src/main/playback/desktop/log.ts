import type { PictureIdentity, Summary } from '../../../shared/nativeViewer'
import type { DocumentEvent } from '../document'
import type { Body, Scope } from '../wire'
import type { Attempt, Event } from '../worker'
import type { BakeFailure } from './motif'
import { inspection } from './policy'

export interface Log {
  line(message: string): void
  diagnostic(message: string): void
  failure(message: string): void
}

export function json(value: unknown) {
  return JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v)
    : v instanceof Error ? { ...v, message: v.message } : v)
}

function outcome({ command, view, revision, terminal, complete }: Attempt) {
  const identity = { command, view, revision, complete, terminal: terminal?.kind }
  switch (terminal?.kind) {
    case 'Failure': return { ...identity, reason: terminal.reason }
    case 'Invalid': return { ...identity, error: terminal.body.error }
    case 'Ended': case 'Refused': return { ...identity, reason: terminal.body.reason }
    case 'Fault': return { ...identity, fault: terminal.body }
    default: return identity
  }
}

type Source = {
  mediaId: string
  clipIndices: number[]
  decodePath: { lane: string, device?: string }
}

function sourceReport(clips: Body<'Planned'>['clips']) {
  const sources = new Map<string, Source>()
  for (const { mediaId, clipIndex, decodePath } of clips) {
    const existing = sources.get(mediaId)
    if (existing) existing.clipIndices.push(clipIndex)
    else {
      const { lane } = decodePath
      const device = lane === 'vaapi' ? /^\/dev\/dri\/(renderD\d+)$/.exec(decodePath.device)?.[1] : undefined
      sources.set(mediaId, { mediaId, clipIndices: [clipIndex], decodePath: { lane, device } })
    }
  }
  return [...sources.values()]
}

function absent({ layer, ranges }: Parameters<BakeFailure>[0]) {
  return `absent layer ${layer} frames ${ranges.map(({ start, end }) => `[${start}, ${end})`).join(', ')}`
}

export function playbackLog(sink: Log) {
  // The attachment forwards Ready's scope only when the revision actually serves.
  const ready = new WeakMap<Scope, { delivery: Body<'Ready'>['delivery'], sources: Source[] }>()
  let next = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: string | undefined

  function line(message: string, failed = false) {
    const text = '[native-video] ' + message
    sink.line(text)
    if (failed) sink.failure(text)
  }
  let interval: ReturnType<typeof setInterval> | undefined
  let stats: Summary | undefined
  let publication: (PictureIdentity & { heldMs: number }) | undefined

  function cancel() {
    clearInterval(interval)
    interval = stats = publication = undefined
    clearTimeout(timer)
    timer = undefined
    latest = undefined
  }
  function summarize() {
    if (!latest) return
    line(latest)
    next = performance.now() + inspection.summaryMs
    cancel()
  }
  function sample(message: string) {
    latest = message
    const delay = next - performance.now()
    if (delay <= 0) summarize()
    else timer ??= setTimeout(summarize, Math.ceil(delay))
  }
  function picture(identity: PictureIdentity, heldMs: number) {
    publication = { ...identity, heldMs }
  }
  function serving() {
    interval = setInterval(() => {
      if (publication || stats?.late || stats?.hold || stats?.none) {
        line('Picture ' + json({ ...publication, ticks: stats ?? null }))
      }
      publication = stats = undefined
    }, inspection.summaryMs)
  }
  function summary(value: Summary) {
    stats = value
  }
  function document(event: DocumentEvent) {
    if ('view' in event) {
      cancel()
      const report = event.kind === 'serving' ? { ...event, ...ready.get(event.scope) } : event
      if (event.kind === 'refused' && typeof event.reason === 'object' && 'refused' in event.reason
        && typeof event.reason.refused === 'object' && 'absent' in event.reason.refused) {
        line(json({ ...event, detail: absent(event.reason.refused.absent) }), true)
        return
      }
      line(json(report), event.kind === 'failed' || event.kind === 'denied' || event.kind === 'refused')
    } else if (event.kind === 'Inspection') {
      // Keep the last paused seek even if no further picture arrives.
      const { scope, publication, selections } = event.body
      sample('Inspection ' + json({ scope, positionUs: publication.positionUs, selections }))
    }
  }
  function launch(worker: bigint) {
    const name = 'worker=' + worker
    // The supervisor allows one candidate per launch and validates Ready against its plan.
    let sources: Source[] = []
    return (event: Event) => {
      if (event.kind === 'Planned') {
        const { clips, ...body } = event.body
        sources = sourceReport(clips)
        sink.diagnostic(`[native-video] ${name} ${json({ kind: event.kind, body: { ...body, sources } })}`)
        return
      }
      if (event.kind === 'Ready') ready.set(event.body.scope, { delivery: event.body.delivery, sources })
      supervisor(name, event)
    }
  }
  function supervisor(name: string, event: Event) {
    if (event.kind === 'Settled') {
      const { exit, diagnosis, attempts, bye } = event.archive
      line(`${name} Settled ${json({ exit, diagnosis, bye, attempts: attempts.map(outcome) })}`,
        exit.kind !== 'clean' || !!diagnosis || !!bye?.fatal || !!bye?.reportingFailed)
    } else if (event.kind === 'GuardError' || event.kind === 'Failure' || event.kind === 'Unsent') {
      line(`${name} ${json(event)}`, true)
    } else if (event.kind !== 'Inspection' && event.kind !== 'Picture') {
      sink.diagnostic(`[native-video] ${name} ${json(event)}`)
    }
  }
  const bakeFailed: BakeFailure = (missing, error) => {
    line(json({ detail: absent(missing), bakeFailed: error }), true)
  }
  return { line, document, bakeFailed, launch, cancel, picture, serving, summary }
}

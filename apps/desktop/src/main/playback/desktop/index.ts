import type { PlaybackResolution } from '../../../shared/app-settings'
import { pageConditions, slowReasons, type Availability, type Control, type ViewRevision } from '../../../shared/nativeViewer'
import { createDocument, type DocumentEvent, type DocumentHost, type ProjectSource } from '../document'
import type { Amounts, GovernorOptions, Wake } from '../governor'
import { hardwareLimits } from '../governor/hardware'
import type { Scope } from '../wire'
import { startWorker, type Denial, type Event, type Host } from '../worker'
import { admission } from './admission'
import { proxyFiles, type Files } from './files'
import { createHandover } from './handover'
import { json, playbackLog, type Log } from './log'
import { pageClock } from './playhead'
import { inspection, viewer } from './policy'
import type { SurfaceChannel } from './iosurface'
import { createPictures } from './text'
import { createViewer, type ViewerPage } from './viewer'

export interface Desktop {
  delivery: Exclude<DocumentHost['delivery'], 'shared-iosurface'>
  viewer?: ViewerPage
  motifStore?: import('./motif').MotifStore
  watchResolution?(change: (setting: PlaybackResolution) => void): void
  openSurfaces?(): SurfaceChannel
  project(): ProjectSource | null
  control(message: Control): void
  epochBase?: bigint
  files: Files
  resolve: DocumentHost['resolve']
  budgets: Pick<GovernorOptions, 'preview' | 'buffers' | 'resources'>
  process: Pick<Host, 'binary' | 'env' | 'spawn'> & Required<Pick<Host, 'guard' | 'release'>>
  exists(path: string): boolean
  log: Log
  start?: typeof startWorker
  documentEvent?(event: DocumentEvent): void
  workerEvent?(worker: bigint, event: Event): void
  wake?(worker: bigint, cause: Wake): void
  offerSkipped?(scope: ViewRevision, reason: Denial['reason'], amounts: Amounts | undefined, editor: number | undefined, blocked: boolean): void
  capacityDenied?(worker: bigint, scope: Scope, denial: Denial): void
}

function validAvailability(value: unknown): value is Availability {
  if (value === 'available' || pageConditions.some(reason => value === reason)) return true
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false
  // The document matches both identifiers against its canonical decimal strings.
  return slowReasons.some(reason => reason === (value as { reason?: unknown }).reason)
}

function surfaceFailure(event: Event, negotiated: boolean, binding?: bigint) {
  if (event.kind === 'Failure') {
    if (event.reason.kind === 'protocol' && event.reason.error.violation === 'version') return
    if (!negotiated || event.reason.kind === 'host') return 'Mach rendezvous or transfer'
  }
  if (event.kind === 'Invalid' && event.body.scope.session === binding && 'host' in event.body.error) return 'surface rights'
  if (event.kind !== 'Refused' && event.kind !== 'Ended') return
  const { reason } = event.body
  if (event.planDenial?.reason === 'refused') return 'surface allocation'
  if (typeof reason === 'object') {
    if ('refused' in reason && reason.refused === 'adapter') return 'hardware adapter'
    if ('output' in reason && event.body.scope.session === binding) return 'surface binding'
  }
}

export function createPlayback(desktop: Desktop) {
  const log = playbackLog(desktop.log)
  const page = desktop.viewer && createViewer(desktop.viewer, log)
  let delivery: DocumentHost['delivery'] = desktop.delivery
  let retryBytes = false
  let watching = false
  let disabled = false
  let quitting = false
  let attached: ProjectSource | undefined
  const pictures = desktop.viewer && createPictures(message => desktop.viewer!.send(message),
    () => document.picturesChanged(), reason => document.pictureRefused(reason), log.bakeFailed, desktop.motifStore)
  const clock = pageClock(message => {
    try { desktop.control(message) }
    catch { log.line('Editor document unavailable', true) }
  }, sample => document.observe(sample), page && { observe: page.observe, summary: log.summary }, desktop.epochBase)
  const handover = page && createHandover(clock.stop)
  let current: ReturnType<typeof admission> | undefined
  let serial = 0n

  function clear(message: Extract<Control, { kind: 'clear' }>, beforeSend?: () => void) {
    if (handover) {
      clock.stop(undefined)
      handover.clear(message, beforeSend)
    } else clock.stop(message)
  }

  function detach() {
    handover?.supersede()
    page?.end()
    log.cancel()
    // Navigation has already released the sender's leases. A clear would
    // make the departing page open Pixi decoders after that cleanup.
    if (attached && watching && !quitting) clear({ kind: 'clear' })
    else clock.stop(undefined)
    current?.unsubscribe()
    current = undefined
    retryBytes = false
    attached = undefined
    document.detach()
    pictures?.clear()
  }

  function attach() {
    if (!watching || quitting || disabled || attached) return
    const project = desktop.project()
    if (!project) return
    if (!desktop.exists(desktop.process.binary)) {
      disabled = true
      log.line('Missing worker binary ' + desktop.process.binary, true)
      return
    }
    handover?.newView()
    attached = project
    document.attach({
      snapshot: () => project.snapshot(),
      subscribe: change => project.subscribe(event => {
        if (event.replaced) detach()
        else change(event)
      }),
    })
  }

  const document = createDocument({
    pictures: pictures?.prepare, sequences: pictures?.sequences, holdPictures: pictures?.hold,
    mode: page ? 'viewer' : inspection.mode,
    get delivery() { return delivery },
    requireHardware: inspection.requireHardware,
    hardwareLimits: () => hardwareLimits(desktop.budgets.preview),
    policy: page ? viewer.policy : inspection.policy, defer: queueMicrotask,
    ...proxyFiles(desktop.files), resolve: desktop.resolve,
    launch(options, send) {
      const worker = ++serial
      const supervisor = log.launch(worker)
      current?.unsubscribe()
      function fallback(reason: string) {
        log.line(`worker=${worker} shared-iosurface unavailable (${reason}), using bytes`, true)
      }
      let channel: SurfaceChannel | undefined
      if (desktop.openSurfaces && !retryBytes) {
        try { channel = desktop.openSurfaces() }
        catch { fallback('addon or bootstrap registration') }
      }
      retryBytes = false
      delivery = channel ? 'shared-iosurface' : desktop.delivery
      const outputs = page?.launch(channel ?? desktop.delivery)
      const credits = handover?.worker(worker)
      const { wake } = desktop
      const governor = admission(desktop.budgets, delivery, cause => {
        if (cause === 'ledger') handover?.ledgerReleased()
        document.capacityChanged(wake && (() => wake(worker, cause)))
      }, outputs?.provider, desktop.viewer?.luid, credits)
      current = governor
      let negotiated = false
      let setupError: string | undefined
      let binding: bigint | undefined
      let replaced = false
      return (desktop.start ?? startWorker)({
        ...desktop.process, rendezvous: channel, pullPicture: pictures?.pullPicture,
        launch: { ...(page ? viewer.launch(delivery) : inspection.launch), ...options, delivery, worker },
        sampleOnBackpressure: true,
        deadlines: inspection.deadlines, queue: page ? viewer.queue : inspection.queue, tailBytes: inspection.tailBytes,
        after(ms, run) {
          const timer = setTimeout(run, Number(ms))
          return () => clearTimeout(timer)
        },
        stderr(line, truncated) {
          const text = line + (truncated ? '…' : '')
          if (channel && !negotiated && line.startsWith('launch failed:')) setupError = text
          else log.line(`worker=${worker} stderr ${text}`)
        },
        governor: {
          plan: governor.plan,
          capacity(question) {
            const answer = governor.capacity(question)
            if (!Array.isArray(answer)) {
              log.line(`worker=${worker} capacity ${json({ scope: question.scope, denial: answer })}`, true)
              desktop.capacityDenied?.(worker, question.scope, answer)
            }
            return answer
          },
        },
        event(event) {
          outputs?.event(event)
          let failedLaunch = false
          if (!replaced) {
            if (event.kind === 'Ready') binding = undefined
            if (event.kind === 'Planned') binding = event.body.scope.session
            if (current === governor) {
              const reason = channel && surfaceFailure(event, negotiated, binding)
              if (reason) {
                replaced = true
                retryBytes = true
                fallback(setupError ?? reason)
                document.reset()
                return
              }
              failedLaunch = event.kind === 'Failure' && !negotiated
              if (failedLaunch) disabled = true
            }
            supervisor(event)
            if (event.kind === 'HelloAck') negotiated = true
          }
          desktop.workerEvent?.(worker, event)
          send(event)
          if (event.kind === 'Settled') credits?.settled()
          if (event.kind === 'Ended' || event.kind === 'Refused') governor.finished(event.body.scope.session)
          if (failedLaunch) detach()
        },
      })
    },
    event(event) {
      log.document(event)
      if (event.kind !== 'parked') desktop.documentEvent?.(event)
      if (!watching || event.kind === 'resumed') return
      if ('view' in event) {
        const scope = { view: String(event.view), revision: String(event.revision) }
        if (event.kind === 'preparing' || event.kind === 'parked') {
          pictures?.cancelBake()
          current?.reset()
        }
        if (event.kind === 'preparing') {
          handover?.supersede(scope)
          page?.preparing()
          clock.stop({ kind: 'preparing', scope })
        } else if (event.kind === 'serving' && attached) {
          page?.serve(event.scope)
          if (page) log.serving()
          clock.serve(event.view, event.revision, attached.snapshot().root_id)
        } else if (event.kind !== 'staged') {
          if (event.kind === 'failed') page?.end()
          else page?.preparing()
          if (event.kind === 'denied') {
            const reason = event.reason.admissionDenied
            const amounts = current?.denied(reason)
            clear(handover?.offer(scope, reason, amounts, desktop) ?? { kind: 'clear', reason: 'denied' })
          } else if (event.kind === 'parked') {
            clear({ kind: 'clear', reason: 'parked' }, () => desktop.documentEvent?.(event))
          } else clear({ kind: 'clear', reason: event.kind === 'serving' ? 'ended' : event.kind })
        }
      } else if (event.kind === 'Picture') {
        handover?.picture()
        if (page) page.publish(event)
        else event.release()
      }
    },
  })

  if (page) desktop.watchResolution?.(setting => document.setRenderDivisor({ full: 1, half: 2, quarter: 4 }[setting]))

  return {
    editorLoaded() {
      watching = true
      attach()
    },
    textAnswer: pictures?.receive,
    editorGone() {
      watching = false
      pictures?.gone()
      detach()
      document.availability('available')
      page?.gone()
    },
    availability(value: unknown) {
      if (page && watching && validAvailability(value)) document.availability(value)
    },
    acknowledge: page?.acknowledge,
    yielded(value: unknown) {
      if (handover?.yielded(value)) document.capacityChanged()
    },
    observe: clock.receive,
    summary: clock.summary,
    get delivery() { return delivery },
    gpuLost() {
      page?.gpuLost()
      if (delivery !== 'bytes' && current) {
        log.line('GPU process lost, retiring shared view', true)
        detach()
        attach()
      }
    },
    workspaceChanging: detach,
    workspaceOpened: attach,
    filesChanged() { if (attached) document.reset() },
    quit() {
      quitting = true
      detach()
    },
  }
}

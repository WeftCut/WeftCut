import { pageConditions, slowReasons, type Availability, type Control, type ViewRevision } from '../../../shared/nativeViewer'
import { createDocument, type DocumentEvent, type DocumentHost, type ProjectSource } from '../document'
import type { Amounts, GovernorOptions, Wake } from '../governor'
import type { Scope } from '../wire'
import { startWorker, type Denial, type Event, type Host } from '../worker'
import { admission } from './admission'
import { proxyFiles, type Files } from './files'
import { createHandover } from './handover'
import { json, playbackLog, type Log } from './log'
import { pageClock } from './playhead'
import { inspection, viewer } from './policy'
import { createViewer, type ViewerPage } from './viewer'

export interface Desktop {
  viewer?: ViewerPage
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

export function createPlayback(desktop: Desktop) {
  const log = playbackLog(desktop.log)
  const page = desktop.viewer && createViewer(desktop.viewer, log)
  let sharedLaunch = false
  let watching = false
  let disabled = false
  let quitting = false
  let attached: ProjectSource | undefined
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
    sharedLaunch = false
    attached = undefined
    document.detach()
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
    mode: page ? 'viewer' : inspection.mode, shared: desktop.viewer?.shared ?? inspection.shared,
    requireHardware: inspection.requireHardware,
    policy: page ? viewer.policy : inspection.policy, defer: queueMicrotask,
    ...proxyFiles(desktop.files), resolve: desktop.resolve,
    launch(options, send) {
      const worker = ++serial
      const supervisor = log.launch(worker)
      current?.unsubscribe()
      sharedLaunch = options.transport === 'shared-d3d11'
      const delivery = page?.launch(options.transport)
      const credits = handover?.worker(worker)
      const { wake } = desktop
      const governor = admission(desktop.budgets, options.transport, cause => {
        if (cause === 'ledger') handover?.ledgerReleased()
        document.capacityChanged(wake && (() => wake(worker, cause)))
      }, delivery?.provider, desktop.viewer?.luid, credits)
      current = governor
      let negotiated = false
      return (desktop.start ?? startWorker)({
        ...desktop.process, launch: { ...(page ? viewer.launch(options.transport) : inspection.launch), ...options, worker },
        sampleOnBackpressure: true,
        deadlines: inspection.deadlines, queue: page ? viewer.queue : inspection.queue, tailBytes: inspection.tailBytes,
        after(ms, run) {
          const timer = setTimeout(run, Number(ms))
          return () => clearTimeout(timer)
        },
        stderr: (line, truncated) => log.line(`worker=${worker} stderr ${line}${truncated ? '…' : ''}`),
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
          delivery?.event(event)
          supervisor(event)
          desktop.workerEvent?.(worker, event)
          if (event.kind === 'HelloAck') negotiated = true
          const failedLaunch = event.kind === 'Failure' && !negotiated && worker === serial
          if (failedLaunch) disabled = true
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
      if (event.kind === 'resumed') return
      if ('view' in event) {
        const scope = { view: String(event.view), revision: String(event.revision) }
        if (event.kind === 'preparing' || event.kind === 'parked') current?.reset()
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

  return {
    editorLoaded() {
      watching = true
      attach()
    },
    editorGone() {
      watching = false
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
    gpuLost() {
      page?.gpuLost()
      if (page && sharedLaunch && attached) {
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

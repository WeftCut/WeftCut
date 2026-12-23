import { pictureNow, type PictureIdentity, type ViewerMessage, type ViewerRelease } from '../../../shared/nativeViewer'
import type { SlotTexture } from '../../frameCarrier/sharedTextureImport'
import type { Scope } from '../wire'
import type { Event, Launch } from '../worker'
import { outputProvider, type Device, type Generation } from './outputs'
import { viewer } from './policy'
import type { playbackLog } from './log'

export interface MainStage {
  publication: Picture['body']['publication']
  id?: string
  payloadBytes?: number
  sending?: number
  sent?: number
  acknowledged?: number
}

export interface ViewerPage extends Device {
  stage?: MainStage
  shared: boolean
  send(message: ViewerMessage): void
  texture(picture: PictureIdentity, texture: SlotTexture, released: () => void): Promise<void>
}

type Picture = Extract<Event, { kind: 'Picture' }>
type Import = { set: Generation, lost: boolean, finish(): void }

export function createViewer(page: ViewerPage, log: ReturnType<typeof playbackLog>) {
  const live = new Set<Generation>()
  const ready = new WeakMap<Scope, Generation>()
  const imports = new Set<Import>()
  // View end settles the loan but its IPC copy can still be queued. Keep
  // that place occupied until the document acknowledges it or disappears.
  const bytes = new Map<string, ((acknowledged?: boolean) => void) | undefined>()
  const waiting: { send(): void, release(): void }[] = []
  let serial = 0n
  let serving: Generation | undefined
  let epoch = 0n

  function discardWaiting() {
    for (const loan of waiting.splice(0)) loan.release()
  }

  function end() {
    discardWaiting()
    for (const [id, release] of bytes) {
      bytes.set(id, undefined)
      release?.()
    }
  }

  function acknowledge(id: ViewerRelease) {
    const release = bytes.get(id)
    if (!bytes.delete(id)) return
    release?.(true)
    waiting.shift()?.send()
  }

  function retire(set: Generation) {
    set.retired = true
    for (const loan of imports) if (loan.set === set && loan.lost) loan.finish()
  }

  function launch(transport: Launch['transport']) {
    const { provider, sessions } = outputProvider(transport, page, live)
    return {
      provider,
      event(event: Event) {
        if (event.kind === 'Ready') {
          const { scope, outputSet } = event.body
          const set = sessions.get(scope.session)
          if (set) {
            set.outputSet = outputSet
            ready.set(scope, set)
          }
        }
        if (event.kind === 'Ended') {
          const set = sessions.get(event.body.scope.session)
          if (set) retire(set)
        }
        if (event.kind === 'Exit') for (const set of sessions.values()) retire(set)
      },
    }
  }

  function publish({ body: { scope, publication }, release, bytes: data }: Picture) {
    const set = serving
    const { positionUs, output, outputSet } = publication
    if (!set || set.retired || outputSet !== set.outputSet || publication.epoch !== epoch) return release()
    const { width, height } = set
    const id = String(++serial)
    const transport = data ? 'planes' : 'shared-d3d11'
    const picture: PictureIdentity = {
      id, transport, width, height, view: String(scope.view), revision: String(scope.revision),
      epoch: String(epoch), positionUs: String(positionUs),
    }
    // The document forwards the same publication synchronously. Capture its
    // journal row before a queued send or a later launch can replace it.
    const stage = page.stage?.publication === publication ? page.stage : undefined
    if (stage) {
      stage.id = id
      stage.payloadBytes = data?.byteLength ?? 0
    }
    const at = performance.now()
    function finish(acknowledged = false) {
      if (stage && acknowledged && stage.sent !== undefined) stage.acknowledged = pictureNow()
      release()
      log.picture(picture, performance.now() - at)
    }
    if (data) {
      const send = () => {
        bytes.set(id, finish)
        try {
          if (stage) stage.sending = pictureNow()
          page.send({ kind: 'picture', picture, bytes: data })
          if (stage) stage.sent = pictureNow()
        } catch {
          acknowledge(id)
          log.line('Viewer IPC send failed', true)
        }
      }
      // Pending sends retain their worker destination, so the same set
      // ceiling also bounds this queue without copying any pixels.
      if (bytes.size >= viewer.outputCount * viewer.sets) waiting.push({ send, release })
      else send()
      return
    }
    const texture = set.textures[output]
    if (!texture || !set.imports) return release()
    const done = set.imports.retain(finish)
    const loan: Import = {
      set, lost: false,
      finish() {
        // A dead GPU invalidates every import. Never send a live Release
        // for one of those destinations, even on a crossing callback.
        if (loan.lost && !set.retired) return
        imports.delete(loan)
        done()
      },
    }
    imports.add(loan)
    // sendSharedPicture settles failed imports itself. Once imported,
    // even a rejected send needs Chromium's final-reference callback.
    void page.texture(picture, texture, loan.finish).catch(() => log.line('Viewer texture delivery failed', true))
  }

  return {
    launch, publish, end, acknowledge, preparing: discardWaiting,
    gone() { bytes.clear() },
    serve(scope: Scope) {
      serving = ready.get(scope)
    },
    observe(next: bigint) {
      if (epoch !== next) discardWaiting()
      epoch = next
    },
    gpuLost() {
      for (const loan of imports) {
        loan.lost = true
        if (loan.set.retired) loan.finish()
      }
    },
  }
}

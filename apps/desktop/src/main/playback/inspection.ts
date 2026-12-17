import { isDeepStrictEqual } from 'node:util'
import type { Project } from '../state/model'
import type { ActorHandle } from '../state/actor'
import { videoSnapshot, type ProbeVideo } from './snapshot'
import type { OpenWorker, VideoWorker, VideoFrameReport } from './worker'

export interface InspectionDeps {
  actor: Pick<ActorHandle, 'snapshot' | 'subscribe'>
  probe: ProbeVideo
  open: OpenWorker
  playhead(): Promise<{ root_id: string; composition_id: string; t_us: number }>
  report(frame: VideoFrameReport | null): void
}

/** A revision owns its worker. Flush the old process before admitting its
 * replacement so edits never compete with the decoders they supersede. */
export function videoInspection(deps: InspectionDeps) {
  let snapshot: Project | null = null
  let disposed = false
  let revision = new AbortController()
  let worker: VideoWorker | null = null
  let latest = 0
  let idle = Promise.resolve()

  function invalidate() {
    revision.abort()
    revision = new AbortController()
    const previous = worker
    worker = null
    if (previous) idle = idle.then(() => previous.close())
  }

  function inspect(positionUs?: number) {
    if (!snapshot) return idle
    const project = snapshot
    const { signal } = revision
    const ticket = ++latest
    const current = () => !signal.aborted && latest === ticket
    idle = idle.then(async () => {
      if (!current()) return
      if (!project.compositions[project.root_id]?.duration_us) return
      let us = positionUs
      if (us === undefined) {
        const view = await deps.playhead()
        if (!current() || view.root_id !== project.root_id || view.composition_id !== project.root_id) return
        us = view.t_us
      }
      if (!Number.isSafeInteger(us) || us < 0) return
      if (!worker) {
        const packet = await videoSnapshot(project, deps.probe, signal)
        if (!current()) return
        if (!packet) { deps.report(null); return }
        const next = await deps.open(packet, signal)
        if (signal.aborted) { await next?.close(); return }
        worker = next
      }
      if (!current()) return
      const result = await worker?.inspect(us) ?? null
      if (current()) deps.report(result)
    }).catch(async error => {
      if (signal.aborted) return
      const broken = worker
      worker = null
      await broken?.close()
      if (current()) {
        console.warn('[native-video] Inspection unavailable', error)
        deps.report(null)
      }
    })
    return idle
  }

  const unsubscribe = deps.actor.subscribe(({ new_snapshot: next, replaced }) => {
    if (!snapshot) return
    const previous = snapshot
    snapshot = next
    // The actor structurally shares unchanged inputs. Keep a warm session
    // across changes to unrelated settings and project metadata.
    if (!replaced && previous.root_id === next.root_id && previous.project_id === next.project_id
      && previous.compositions[previous.root_id] === next.compositions[next.root_id]
      && previous.media_pool === next.media_pool
      && previous.settings.prefer_proxies === next.settings.prefer_proxies
      && isDeepStrictEqual(previous.settings.proxy_overrides, next.settings.proxy_overrides)) return
    invalidate()
    void inspect()
  })
  function suspend() {
    snapshot = null
    invalidate()
    return idle
  }
  return {
    inspect,
    suspend,
    resume() {
      if (disposed) return idle
      if (snapshot) invalidate()
      snapshot = deps.actor.snapshot()
      return inspect(0)
    },
    dispose() {
      disposed = true
      unsubscribe()
      return suspend()
    },
  }
}

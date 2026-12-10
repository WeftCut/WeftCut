// PROTOTYPE — throwaway, lives on its branch only, never merged.
//
// Question: when an agent's edit lands while the user works in the editor,
// what should the timeline do so the user sees where, without being pulled
// there? Three entrances of the existing review clip mark, switchable from the
// bar (`LandingProto.tsx`), and one chip at the ruler's edge when the landed
// change is outside the visible time range.
//
// The agent's `project:changed` event says who and what it named; what is
// painted stays the review highlight's (`reviewStore`). No main, MCP or format
// change. State is in memory, except the two bar choices in localStorage.
import { create } from 'zustand'

import { listen } from '@/bridge/events'
import { entityKey, type EntityKey, type EntityKind } from '../../shared/review'
import { useProjectStore } from '../state/projectStore'
import { useAgentActivity } from './activityStore'

export type LandingVariant = 'wash' | 'edge' | 'linger'
export const LANDING_VARIANTS: readonly LandingVariant[] = ['wash', 'edge', 'linger']
export const LANDING_VARIANT_NAMES: Record<LandingVariant, string> = {
  wash: 'A · wash (fill fades in ~1 s)',
  edge: 'B · edge (edge pulse only)',
  linger: 'C · linger (soft fill holds ~6 s)',
}
/** How long a clip keeps `data-landed`: its animation's length and a little. */
const HOLD_MS: Record<LandingVariant, number> = { wash: 1400, edge: 1100, linger: 7200 }

/** `sticky`: the edge chip stays until its range is seen. `timed`: it also
 *  goes by itself after `CHIP_TIMED_MS`. */
export type ChipMode = 'sticky' | 'timed'
const CHIP_TIMED_MS = 6000

interface Ref { kind: string; id: string }
interface Landing { client: string; refs: Ref[] }

interface State {
  variant: LandingVariant
  chip: ChipMode
  /** Layer id → the number of its latest landing; a new number restarts the
   *  entrance on a clip that is still playing one. */
  layers: ReadonlyMap<string, number>
  /** Entities a landing named whose changed range has not been on screen. */
  unseen: ReadonlySet<EntityKey>
  /** Who the unseen ones are by: the latest landing's client. */
  client: string | null
  last: Landing | null
}

const stored = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
  try {
    const v = localStorage.getItem(key)
    return allowed.includes(v as T) ? (v as T) : fallback
  } catch { return fallback }
}

export const useLanding = create<State>(() => ({
  variant: stored('proto.landing.variant', LANDING_VARIANTS, 'wash'),
  chip: stored<ChipMode>('proto.landing.chip', ['sticky', 'timed'], 'sticky'),
  layers: new Map(), unseen: new Set(), client: null, last: null,
}))

let seq = 0

/** An agent edit by `client` that named `refs` landed. */
export function land(client: string, refs: readonly Ref[]): void {
  if (refs.length === 0) return
  const n = ++seq
  const s = useLanding.getState()
  const layers = new Map(s.layers)
  const unseen = new Set(s.unseen)
  const mine: EntityKey[] = []
  for (const r of refs) {
    if (r.kind === 'Layer') layers.set(r.id, n)
    const key = entityKey(r.kind as EntityKind, r.id)
    unseen.add(key)
    mine.push(key)
  }
  useLanding.setState({ layers, unseen, client, last: { client, refs: [...refs] } })
  setTimeout(() => {
    const held = useLanding.getState().layers
    const next = new Map([...held].filter(([, at]) => at !== n))
    if (next.size !== held.size) useLanding.setState({ layers: next })
  }, HOLD_MS[s.variant])
  if (s.chip === 'timed') setTimeout(() => markSeen(mine), CHIP_TIMED_MS)
}

/** The changed ranges listing `keys` have been on screen (or timed out). */
export function markSeen(keys: readonly EntityKey[]): void {
  const held = useLanding.getState().unseen
  const next = new Set(held)
  for (const k of keys) next.delete(k)
  if (next.size !== held.size) useLanding.setState({ unseen: next })
}

export function setLandingVariant(variant: LandingVariant): void {
  try { localStorage.setItem('proto.landing.variant', variant) } catch { /* in memory only */ }
  useLanding.setState({ variant })
}

export function setChipMode(chip: ChipMode): void {
  try { localStorage.setItem('proto.landing.chip', chip) } catch { /* in memory only */ }
  useLanding.setState({ chip })
}

/** A clip's running landing number, or null. */
export function useLayerLanded(layerId: string): number | null {
  return useLanding(s => s.layers.get(layerId) ?? null)
}

/** The ids the call behind commit `opId` named in its arguments, or null
 *  while its activity row has not arrived. A commit's own `affected` also
 *  lists what a ripple displaced — those did not land, they moved — and the
 *  row's `affected` is merged with it, so the arguments are the one place
 *  the call's own targets still stand apart. The keys are main's
 *  (`AgentActivityService.run`). Empty when the arguments name none (an add). */
function namedBy(opId: string): ReadonlySet<string> | null {
  const row = useAgentActivity.getState().snapshot?.activities.find(a => a.history_ids.includes(opId))
  if (row === undefined) return null
  const a = (row.args !== null && typeof row.args === 'object' ? row.args : {}) as Record<string, unknown>
  const ids = [a.layer_id, a.layer, a.id, a.track_id, a.track, ...(Array.isArray(a.layer_ids) ? a.layer_ids : [])]
  return new Set(ids.filter((id): id is string => typeof id === 'string'))
}

/** How long a commit waits for its activity row before landing un-narrowed. */
const ROW_WAIT_MS = 400

/** Follow agent commits. Wired by the review store, so it lives exactly while
 *  something paints review marks. */
export function wireLanding(): () => void {
  let disposed = false
  let stop: (() => void) | null = null
  listen<{ op_id?: string; actor_kind?: 'user' | 'agent'; client?: string | null; affected?: Ref[] }>('project:changed', (e) => {
    const p = e.payload
    if (p.actor_kind !== 'agent') return
    const client = p.client ?? 'agent'
    const refs = p.affected ?? []
    const project = useProjectStore.getState().summary?.project_id
    const go = (named: ReadonlySet<string> | null) => {
      if (useProjectStore.getState().summary?.project_id !== project) return
      const direct = named === null ? [] : refs.filter(r => named.has(r.id))
      land(client, direct.length > 0 ? direct : refs)
    }
    const known = p.op_id === undefined ? null : namedBy(p.op_id)
    if (known !== null || p.op_id === undefined) return go(known)
    // The row follows the commit by a moment (main publishes it in a microtask).
    const opId = p.op_id
    const timer = setTimeout(() => { unsubscribe(); go(null) }, ROW_WAIT_MS)
    const unsubscribe = useAgentActivity.subscribe(() => {
      const named = namedBy(opId)
      if (named === null) return
      clearTimeout(timer); unsubscribe(); go(named)
    })
  }).then((u) => { if (disposed) u(); else stop = u }).catch(() => { /* no bridge (tests) */ })
  // Another project: nothing landed in it yet.
  const stopProject = useProjectStore.subscribe((s, prev) => {
    if (s.summary?.project_id !== prev.summary?.project_id) useLanding.setState({ layers: new Map(), unseen: new Set(), client: null, last: null })
  })
  return () => { disposed = true; stop?.(); stopProject() }
}

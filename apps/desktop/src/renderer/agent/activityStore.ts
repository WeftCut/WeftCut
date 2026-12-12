import { useEffect } from 'react'
import { create } from 'zustand'
import { listen } from '@/bridge/events'
import { invoke } from '@/bridge/ipc'
import { AGENT_ACTIVITY_EVENT, AGENT_VIEW_EVENT, type AgentActivitySnapshot, type AgentActivityUpdate } from '../../shared/agent-activity'
import { settleExpanded, withOpenTackRow } from './expansion'
import { setFilmView } from '../state/compositionAnchorStore'

/** The agent panel's tabs, in display order: Activity · Tacks · Changes. */
export const AGENT_PANEL_TABS = ['activity', 'tacks', 'changes'] as const
export type AgentPanelTab = (typeof AGENT_PANEL_TABS)[number]


interface AgentPanelState {
  snapshot: AgentActivitySnapshot | null
  ready: boolean
  mode: 'editor' | 'agent'
  seenSession: string | null
  filter: 'all' | 'errors'
  expanded: Record<string, boolean>
  /** Unsent reply drafts keyed by tack id, kept across accordion switches and
   *  tab changes until sent, cleared, or the tack / project leaves. */
  tackDrafts: Record<string, string>
  anchor: { id: string; offset: number } | null
  following: boolean
  /** The open tab. The review focus (`reviewFocus.ts`) keeps an item only
   *  while the tab listing it is open. */
  tab: AgentPanelTab
  /** The Tacks switch: whether the editor timeline has its Review lane of tack
   *  chips (`reviewLaneExists`). */
  tacksShown: boolean
  /** The Changes switch: whether the editor timeline paints the unreviewed
   *  changes' standing marks — on clips, lanes, markers and the ruler's
   *  changed ranges (`timeline/ReviewMarks.tsx`, `RulerRanges`). A focused
   *  change, range or tack paints whatever either switch says: it was asked
   *  for (`reviewFocus.ts`). Both runtime-only like the material they show:
   *  on by default, kept across project openings within one app run, not
   *  persisted. */
  changesShown: boolean
  /** How many agent panels are on screen now (`useAgentPanelShown`): the
   *  agent view's record pane, the editor's Agent panel while its tab shows. */
  shownPanels: number
  receive: (snapshot: AgentActivitySnapshot) => void
  toggle: (id: string, defaultValue?: boolean) => void
  setOpenTack: (id: string | null) => void
  setTackDraft: (id: string, text: string) => void
}

export const useAgentActivity = create<AgentPanelState>((set) => ({
  snapshot: null, ready: false, mode: 'editor', seenSession: null,
  filter: 'all', expanded: {}, tackDrafts: {}, anchor: null, following: true,
  tab: 'activity', tacksShown: true, changesShown: true, shownPanels: 0,
  receive: snapshot => set(s => {
    // Revisions are monotonically increasing across project-open instances.
    if (s.snapshot && snapshot.revision <= s.snapshot.revision) return s
    const changedProject = s.snapshot?.workspace_id !== snapshot.workspace_id
    const newSession = snapshot.session && snapshot.session.id !== s.seenSession
    const retained = snapshot.evicted !== s.snapshot?.evicted ? new Set(snapshot.activities.flatMap(a => [a.id, `reads-${a.id}`, `session-${a.id}`])) : null
    const kept = retained ? Object.fromEntries(Object.entries(s.expanded).filter(([key]) => key === 'connections' || key.startsWith('tack') || retained.has(key))) : s.expanded
    // What a section shows moves with the snapshot; its state does not (expansion.ts).
    const expanded = s.snapshot && !changedProject ? settleExpanded(s.snapshot, snapshot, kept) : kept
    const draftIds = Object.keys(s.tackDrafts)
    const liveTacks = !changedProject && draftIds.length > 0 ? new Set(snapshot.tacks.map(t => t.id)) : null
    const tackDrafts = liveTacks && draftIds.some(id => !liveTacks.has(id))
      ? Object.fromEntries(Object.entries(s.tackDrafts).filter(([id]) => liveTacks.has(id)))
      : s.tackDrafts
    return {
      snapshot, ready: true,
      mode: newSession ? 'agent' : changedProject ? 'editor' : s.mode,
      seenSession: snapshot.session?.id ?? (changedProject ? null : s.seenSession),
      ...(expanded !== s.expanded ? { expanded } : {}),
      ...(tackDrafts !== s.tackDrafts ? { tackDrafts } : {}),
      ...(changedProject ? { filter: 'all' as const, expanded: {}, tackDrafts: {}, anchor: null, following: true } : {}),
    }
  }),
  toggle: (id, defaultValue = false) => set(s => ({ expanded: { ...s.expanded, [id]: !(s.expanded[id] ?? defaultValue) } })),
  setOpenTack: (id) => set(s => ({ expanded: withOpenTackRow(s.expanded, id) })),
  setTackDraft: (id, text) => set(s => {
    if (text === '') {
      if (!(id in s.tackDrafts)) return s
      const { [id]: _, ...rest } = s.tackDrafts
      return { tackDrafts: rest }
    }
    return s.tackDrafts[id] === text ? s : { tackDrafts: { ...s.tackDrafts, [id]: text } }
  }),
}))

/** Count the calling panel as on screen while `shown`. */
export function useAgentPanelShown(shown: boolean): void {
  useEffect(() => {
    if (!shown) return
    useAgentActivity.setState(s => ({ shownPanels: s.shownPanels + 1 }))
    return () => useAgentActivity.setState(s => ({ shownPanels: s.shownPanels - 1 }))
  }, [shown])
}

/** The review's own list is in front of the user: an agent panel on screen,
 *  showing its Changes tab. Every panel shows the one shared tab. */
export const useChangesOnScreen = (): boolean =>
  useAgentActivity(s => s.shownPanels > 0 && s.tab === 'changes')

// The agent view watches the film: the preview and the review's surfaces
// read the root while it holds the window (`filmView`).
useAgentActivity.subscribe((s, prev) => { if (s.mode !== prev.mode) setFilmView(s.mode === 'agent') })

/** Subscribe before snapshot; late snapshots cannot overwrite newer events.
 * A low-frequency reconciliation also repairs dropped IPC notifications. */
export async function wireAgentActivity(): Promise<() => void> {
  let disposed = false
  let pending = false
  let again = false
  const refresh = async () => {
    if (pending) { again = true; return }
    pending = true
    try {
      const snapshot = await invoke<AgentActivitySnapshot>('agent_activity_snapshot')
      if (!disposed) useAgentActivity.getState().receive(snapshot)
    } catch { /* next reconciliation retries; don't invent an empty snapshot */ }
    finally {
      pending = false
      if (again && !disposed) { again = false; void refresh() }
    }
  }
  const stop = await listen<AgentActivityUpdate>(AGENT_ACTIVITY_EVENT, e => {
    if (disposed) return
    const current = useAgentActivity.getState().snapshot, update = e.payload
    if (current && update.revision <= current.revision) return
    if (!update.reset && (!current || current.revision !== update.from_revision)) { void refresh(); return }
    const activities = new Map((update.reset ? [] : current?.activities ?? []).map(a => [a.id, a]))
    for (const id of update.removed_ids) activities.delete(id)
    for (const a of update.activities) activities.set(a.id, a)
    // Tacks ride the same delta: changed records replace in place, new ones
    // append, so the merged list stays in creation order.
    const tacks = new Map((update.reset ? [] : current?.tacks ?? []).map(t => [t.id, t]))
    for (const id of update.removed_tack_ids ?? []) tacks.delete(id)
    for (const t of update.tacks ?? []) tacks.set(t.id, t)
    useAgentActivity.getState().receive({ ...update, activities: [...activities.values()], tacks: [...tacks.values()] })
  })
  const stopView = await listen<{ workspace_id: string }>(AGENT_VIEW_EVENT, e => {
    if (!disposed && e.payload.workspace_id === useAgentActivity.getState().snapshot?.workspace_id) {
      useAgentActivity.setState({ mode: 'agent' })
    }
  })
  await refresh()
  const timer = setInterval(() => void refresh(), 3000)
  return () => { disposed = true; clearInterval(timer); stop(); stopView() }
}

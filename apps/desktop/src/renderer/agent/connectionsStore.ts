// The MCP host's connections as main last said them: fetched once when the
// first reader arrives, then kept current by main's push
// (`AGENT_CONNECTIONS_EVENT`). Wired only while something reads it.
import { useEffect } from 'react'
import { create } from 'zustand'
import { listen } from '@/bridge/events'
import { invoke } from '@/bridge/ipc'
import { AGENT_CONNECTIONS_CHANNEL, AGENT_CONNECTIONS_EVENT, type AgentConnectionSnapshot } from '../../shared/agent-activity'

/** Null until the first answer, and when the fetch failed. A snapshot stays
 *  after the last reader leaves, until the next one's fetch replaces it. */
export const useAgentConnectionsStore = create<{ snapshot: AgentConnectionSnapshot | null }>(() => ({ snapshot: null }))

let readers = 0
let unwire: (() => void) | null = null

function wire(): () => void {
  let live = true
  // A push is newer than any fetch still in flight.
  let pushed = false
  const stop = listen<AgentConnectionSnapshot>(AGENT_CONNECTIONS_EVENT, (e) => {
    if (!live) return
    pushed = true
    useAgentConnectionsStore.setState({ snapshot: e.payload })
  })
  // Subscribed first, so nothing said between the fetch and the subscribe is lost.
  void (async () => {
    await stop.catch(() => {})
    let snapshot: AgentConnectionSnapshot | null = null
    try { snapshot = await invoke<AgentConnectionSnapshot>(AGENT_CONNECTIONS_CHANNEL) } catch { /* said as null */ }
    if (live && !pushed) useAgentConnectionsStore.setState({ snapshot })
  })()
  return () => {
    live = false
    void stop.then((f) => f(), () => {})
  }
}

/** Holds the wiring until the returned release is called. */
function retain(): () => void {
  if (readers++ === 0) unwire = wire()
  let released = false
  return () => {
    if (released) return
    released = true
    if (--readers === 0) { unwire?.(); unwire = null }
  }
}

/** Calls `listener` with every new snapshot until unsubscribed. */
export function subscribeAgentConnections(listener: (snapshot: AgentConnectionSnapshot | null) => void): () => void {
  const release = retain()
  const unsubscribe = useAgentConnectionsStore.subscribe((s, prev) => { if (s.snapshot !== prev.snapshot) listener(s.snapshot) })
  return () => { unsubscribe(); release() }
}

/** The connections now, re-rendering on every change. */
export function useAgentConnections(): AgentConnectionSnapshot | null {
  useEffect(() => retain(), [])
  return useAgentConnectionsStore((s) => s.snapshot)
}

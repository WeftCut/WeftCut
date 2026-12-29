// @vitest-environment jsdom
// The connections the agent panel and the app's walkthroughs read: one fetch,
// then main's push.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { AGENT_CONNECTIONS_CHANNEL, AGENT_CONNECTIONS_EVENT, type AgentConnectionSnapshot } from '../../shared/agent-activity'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
}))
vi.mock('@/bridge/ipc', () => ({ invoke: mocks.invoke }))
vi.mock('@/bridge/events', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    mocks.listeners.set(name, fn)
    return () => { if (mocks.listeners.get(name) === fn) mocks.listeners.delete(name) }
  }),
}))

import { subscribeAgentConnections, useAgentConnections, useAgentConnectionsStore } from './connectionsStore'

const at = '2026-01-01T00:00:00.000Z'
const snapshot = (...clients: string[]): AgentConnectionSnapshot => ({
  available: true,
  url: 'http://127.0.0.1:1/mcp',
  connections: clients.map((client) => ({ id: client, client, version: '1', connected_at: at, last_activity_at: at })),
})
const push = (s: AgentConnectionSnapshot) => act(() => { mocks.listeners.get(AGENT_CONNECTIONS_EVENT)?.({ payload: s }) })
/// The subscribe's fetch was asked; its answer is not awaited.
const asked = () => vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled())
/// The subscribe's fetch has answered and the store has taken the answer:
/// the store's own handler was attached first, so it has run by the time
/// every answer settles here.
const settle = () => act(async () => {
  await asked()
  await Promise.allSettled(mocks.invoke.mock.results.map((r) => r.value))
})

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(snapshot())
  useAgentConnectionsStore.setState({ snapshot: null })
})
afterEach(() => cleanup())

describe('useAgentConnections', () => {
  it('fetches the connections once, then follows the push', async () => {
    const { result } = renderHook(() => useAgentConnections())
    await settle()
    expect(result.current).toEqual(snapshot())
    push(snapshot('claude-code'))
    expect(result.current?.connections.map((c) => c.client)).toEqual(['claude-code'])
    push(snapshot())
    expect(result.current?.connections).toEqual([])
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith(AGENT_CONNECTIONS_CHANNEL)
  })

  it('keeps a push over the answer of a fetch it overtook', async () => {
    let answer: (s: AgentConnectionSnapshot) => void = () => {}
    mocks.invoke.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const { result } = renderHook(() => useAgentConnections())
    await asked()
    push(snapshot('codex'))
    await act(async () => { answer(snapshot()) })
    expect(result.current?.connections.map((c) => c.client)).toEqual(['codex'])
  })

  it('says nothing is known when the fetch fails', async () => {
    useAgentConnectionsStore.setState({ snapshot: snapshot('stale') })
    mocks.invoke.mockRejectedValue(new Error('no host'))
    const { result } = renderHook(() => useAgentConnections())
    await settle()
    expect(result.current).toBeNull()
  })

  it('listens while anything reads, through one subscription, and stops after the last reader', async () => {
    const first = renderHook(() => useAgentConnections())
    const heard = vi.fn()
    const unsubscribe = subscribeAgentConnections(heard)
    await settle()
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    push(snapshot('claude-code'))
    expect(heard).toHaveBeenLastCalledWith(snapshot('claude-code'))

    first.unmount()
    expect(mocks.listeners.has(AGENT_CONNECTIONS_EVENT)).toBe(true)
    unsubscribe()
    await settle()
    expect(mocks.listeners.has(AGENT_CONNECTIONS_EVENT)).toBe(false)
  })
})

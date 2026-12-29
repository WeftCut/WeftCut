import { describe, expect, it } from 'vitest'
import { Inbox, LISTENER_CAPACITY, NUDGE_LEASE_MS, hostSessionOf, parseInboxRequest, type InboxConnection, type InboxRequest } from './inbox'
import type { TackReader } from '../agent/tacks'

/** An inbox over connections and messages the test owns. A message is its
 *  order number and the connections it is for (null = every one). */
function setup(listeningChanged?: () => void) {
  const connections: InboxConnection[] = []
  const messages: { n: number; to: string[] | null }[] = []
  let clock = 1_000_000
  const inbox = new Inbox({
    connections: () => connections,
    userMessages: (readers: readonly TackReader[] | null) => messages
      .filter((m) => readers === null || m.to === null || readers.some((r) => m.to!.includes(r.connection_id)))
      .map((m) => m.n),
    now: () => clock,
    ...(listeningChanged ? { listeningChanged } : {}),
  })
  const connect = (id: string, hostProcess: string | null, sessions: string[] = []) => {
    const c = { id, client: `client-${id}`, hostProcess, sessions: new Set(sessions) }
    connections.push(c)
    return c
  }
  const write = (to: string[] | null = null) => { messages.push({ n: messages.length + 1, to }); inbox.changed() }
  const check = (req: Omit<InboxRequest, 'op'>) => inbox.check({ op: 'check', ...req })
  /** Check and acknowledge, as the command does once it has printed. */
  const hear = (req: Omit<InboxRequest, 'op'>) => {
    const a = check(req)
    if (a.new > 0) inbox.ack({ op: 'ack', listener: a.listener, top: a.top, test: a.test })
    return a
  }
  return { inbox, connections, connect, write, check, hear, advance: (ms: number) => { clock += ms } }
}

/** A hook of the host process `host`, a shell below it. */
const under = (host: string) => ['hook:1', 'shell:1', host]

describe('who is asking', () => {
  it('matches a hook to the connection its own host started, and to no other', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.connect('b', 'claude:2')
    s.write(['a'])
    expect(s.check({ session: 'sa', chain: under('claude:1') })).toMatchObject({ new: 1, kind: 'tack' })
    expect(s.check({ session: 'sb', chain: under('claude:2') }).new).toBe(0)
  })

  it('stays silent for a session that has no connection', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write()
    expect(s.check({ session: 'elsewhere', chain: under('claude:9') }).new).toBe(0)
    expect(s.check({ chain: under('claude:9') }).new).toBe(0)
  })

  it('matches by the session id a connection named, wherever the hook runs', () => {
    const s = setup()
    s.connect('x', 'daemon:1', ['thread-x'])
    s.connect('y', 'daemon:1', ['thread-y'])
    s.write(['x'])
    expect(s.check({ session: 'thread-x', chain: ['hook:1'] }).new).toBe(1)
    expect(s.check({ session: 'thread-y', chain: under('daemon:1') }).new).toBe(0)
  })

  it('leaves the connections other sessions claimed out of a process match', () => {
    const s = setup()
    // One daemon runs every thread's server; thread x has called, y has not.
    s.connect('x', 'daemon:1', ['thread-x'])
    s.connect('y', 'daemon:1')
    s.write(['x'])
    expect(s.check({ session: 'thread-y', chain: under('daemon:1') }).new).toBe(0)
    s.write(['y'])
    expect(s.check({ session: 'thread-y', chain: under('daemon:1') }).new).toBe(1)
  })

  it('matches an asker that names no session to every connection of its host', () => {
    const s = setup()
    s.connect('x', 'agy:1', ['conversation-x'])
    s.write(['x'])
    expect(s.check({ chain: under('agy:1') }).new).toBe(1)
  })

  it('never matches a connection made by URL by process', () => {
    const s = setup()
    s.connect('a', null)
    s.write()
    expect(s.check({ session: 'sa', chain: under('claude:1') }).new).toBe(0)
  })
})

describe('told once', () => {
  it('announces a message once per listener, to each listener', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.connect('b', 'claude:2')
    s.write()
    expect(s.hear({ session: 'sa', chain: under('claude:1') }).new).toBe(1)
    expect(s.hear({ session: 'sa', chain: under('claude:1') }).new).toBe(0)
    expect(s.hear({ session: 'sb', chain: under('claude:2') }).new).toBe(1)
    s.write()
    expect(s.hear({ session: 'sa', chain: under('claude:1') })).toMatchObject({ new: 1, top: 2 })
  })

  it('counts every message the listener was not told yet', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write(); s.write(); s.write()
    expect(s.hear({ session: 'sa', chain: under('claude:1') }).new).toBe(3)
  })

  it('holds a nudge handed out from a second asker, and hands it out again if never acknowledged', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write()
    const ask = { session: 'sa', chain: under('claude:1') }
    expect(s.check(ask).new).toBe(1)
    // The waiter printed nothing yet; the turn-start hook must not announce it too.
    expect(s.check(ask).new).toBe(0)
    s.advance(NUDGE_LEASE_MS + 1)
    // The first command died before printing: nothing was lost.
    expect(s.hear(ask).new).toBe(1)
    s.advance(NUDGE_LEASE_MS + 1)
    expect(s.check(ask).new).toBe(0)
  })

  it('keeps one record per key whichever session asks, and one per session without a key', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write()
    expect(s.hear({ key: 'k', session: 's1', chain: under('claude:1') }).listener).toBe('key:k')
    expect(s.hear({ key: 'k', session: 's2', chain: under('claude:1') }).new).toBe(0)
    expect(s.hear({ session: 's1', chain: under('claude:1') })).toMatchObject({ listener: 'session:s1', new: 1 })
  })

  it('forgets the listener that asked longest ago when full, never one that waits', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write()
    const waiting = s.inbox.wait({ op: 'wait', key: 'waiter', chain: ['nobody:1'] }, new Promise(() => {}))
    for (let i = 0; i < LISTENER_CAPACITY + 5; i++) { s.advance(1); s.hear({ key: `k${i}`, chain: under('claude:1') }) }
    expect(s.inbox.listening().map((l) => l.id)).toEqual(['key:waiter'])
    // The oldest was dropped, so it hears the message once more; a recent one does not.
    expect(s.hear({ key: 'k0', chain: under('claude:1') }).new).toBe(1)
    expect(s.hear({ key: `k${LISTENER_CAPACITY}`, chain: under('claude:1') }).new).toBe(0)
    s.inbox.close()
    await waiting
  })
})

describe('waiting', () => {
  const never = new Promise<void>(() => {})

  it('answers at once when something is already new', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write()
    expect((await s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1') }, never)).new).toBe(1)
    expect(s.inbox.listening()).toEqual([])
  })

  it('holds the asker until a message for it is written', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.connect('b', 'claude:2')
    let answered = false
    const wait = s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1') }, never).then((a) => { answered = true; return a })
    expect(s.inbox.listening()).toMatchObject([{ id: 'session:sa', match: 'process', connections: ['a'] }])
    s.write(['b'])
    await Promise.resolve()
    expect(answered).toBe(false)
    s.write(['a'])
    expect((await wait).new).toBe(1)
    expect(s.inbox.listening()).toEqual([])
  })

  it('wakes a waiter whose connection appears after it began to wait', async () => {
    const s = setup()
    s.write()
    const wait = s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1') }, never)
    s.connect('a', 'claude:1')
    s.inbox.changed()
    expect((await wait).new).toBe(1)
  })

  it('answers the older wait of a listener replaced when a newer one starts', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    const ask: InboxRequest = { op: 'wait', session: 'sa', chain: under('claude:1') }
    const older = s.inbox.wait(ask, never)
    const newer = s.inbox.wait(ask, never)
    expect(await older).toMatchObject({ replaced: true, new: 0 })
    expect(s.inbox.listening()).toHaveLength(1)
    s.write()
    expect(await newer).toMatchObject({ replaced: false, new: 1 })
  })

  it('stops listing a listener whose asker went away', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    let leave!: () => void
    const wait = s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1') }, new Promise((r) => { leave = r }))
    expect(s.inbox.listening()).toHaveLength(1)
    leave()
    expect((await wait).new).toBe(0)
    expect(s.inbox.listening()).toEqual([])
  })

  it('says who listens may have changed whenever a wait opens, ends or matches other connections', async () => {
    const said: string[][] = []
    const s = setup(() => said.push(s.inbox.listening().flatMap((l) => l.connections)))
    s.connect('a', 'claude:1')
    const ask = { op: 'wait' as const, session: 'sa', chain: under('claude:1') }
    const first = s.inbox.wait(ask, never)
    expect(said.at(-1)).toEqual(['a'])
    s.connect('b', 'claude:1')
    s.inbox.changed()
    expect(said.at(-1)).toEqual(['a', 'b'])
    s.write()
    await first
    expect(said.at(-1)).toEqual([])
  })

  it('ends a wait at its limit with nothing new', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    expect(await s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1'), max_wait_ms: 1 }, never)).toMatchObject({ new: 0, replaced: false })
  })
})

describe('the test nudge', () => {
  it('reaches the listeners of the host that sent it, once, and no other host', async () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.connect('b', 'claude:2')
    const mine = s.inbox.wait({ op: 'wait', session: 'sa', chain: under('claude:1') }, new Promise(() => {}))
    s.inbox.test({ op: 'test', chain: under('claude:1') })
    const answer = await mine
    expect(answer).toMatchObject({ new: 1, kind: 'test' })
    s.inbox.ack({ op: 'ack', listener: answer.listener, test: answer.test })
    expect(s.check({ session: 'sa', chain: under('claude:1') }).new).toBe(0)
    expect(s.check({ session: 'sb', chain: under('claude:2') }).new).toBe(0)
  })

  it('reaches every listener when its sender has no connection', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.inbox.test({ op: 'test', chain: ['terminal:1'] })
    expect(s.check({ session: 'sa', chain: under('claude:1') }).kind).toBe('test')
    expect(s.check({ all: true, key: 'mine' }).kind).toBe('test')
  })
})

describe("the user's own listener", () => {
  it('hears every message once, with no connection at all', () => {
    const s = setup()
    s.connect('a', 'claude:1')
    s.write(['a'])
    s.write(['a'])
    expect(s.hear({ all: true })).toMatchObject({ new: 2, listener: 'user:default' })
    expect(s.hear({ all: true }).new).toBe(0)
    s.write(['a'])
    expect(s.hear({ all: true }).new).toBe(1)
    // It is not the agent listener of the same key.
    expect(s.hear({ key: 'default', chain: under('claude:1') }).new).toBe(3)
  })
})

describe('what crosses the wire', () => {
  it("reads the host session from the `_meta` keys hosts send", () => {
    expect(hostSessionOf({ sessionId: 's', progressToken: 1 })).toBe('s')
    expect(hostSessionOf({ 'antigravity.google/conversation_id': 'c' })).toBe('c')
    expect(hostSessionOf({ 'claudecode/toolUseId': 't' })).toBeNull()
    expect(hostSessionOf(undefined)).toBeNull()
  })

  it('refuses a body that is not a request and drops fields of the wrong type', () => {
    expect(parseInboxRequest(null)).toBeNull()
    expect(parseInboxRequest({ op: 'read' })).toBeNull()
    expect(parseInboxRequest({ op: 'check', key: 7, session: 's', chain: ['a', 1, 'b'], all: 'yes', top: '3' }))
      .toEqual({ op: 'check', all: false, session: 's', chain: ['a', 'b'] })
  })
})

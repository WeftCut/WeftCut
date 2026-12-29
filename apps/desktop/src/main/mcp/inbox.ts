// apps/desktop/src/main/mcp/inbox.ts
// The inbox (ADR 0193): tells a listener that a tack message is new for it,
// never what the message says. Beside MCP, on the same listener; `weftcut
// inbox` (cli/inbox.go) is what asks. This file owns who is asking, what each
// listener was told, and who is waiting. It reads the tacks and never writes
// them: a message is seen only by the tacks read.
import type { TackReader } from '../agent/tacks.js'

/** The stdio server's parent process, on its initialize request. The name is
 *  shared with the binary (`cli/inbox.go`). */
export const HOST_PROCESS_HEADER = 'x-weftcut-host-process'

/** How long a nudge handed out waits for its acknowledgement before it is
 *  handed out again. Until then no other asker of that listener gets it, so a
 *  waiter and a turn-start hook do not both announce one message. */
export const NUDGE_LEASE_MS = 5_000

/** The longest one wait is held. The command asks again until its own limit. */
export const INBOX_WAIT_LIMIT_MS = 60 * 60_000

/** Listeners kept at once. A listener is a session of some host, and a hook
 *  set up at user level asks from every one of them. */
export const LISTENER_CAPACITY = 500

/** The `_meta` keys under which a host's tool calls carry the session id its
 *  hooks are given: Codex, agy. Claude Code sends none. */
const SESSION_META_KEYS = ['sessionId', 'antigravity.google/conversation_id']

/** The host session a request's `_meta` names, if it names one. */
export function hostSessionOf(meta: unknown): string | null {
  if (typeof meta !== 'object' || meta === null) return null
  for (const k of SESSION_META_KEYS) {
    const v = (meta as Record<string, unknown>)[k]
    if (typeof v === 'string' && v !== '') return v
  }
  return null
}

/** An MCP connection as the inbox matches it. */
export interface InboxConnection {
  id: string
  client: string
  /** The process that started the connection's stdio server; null for a
   *  connection made by URL. */
  hostProcess: string | null
  /** The host sessions its calls have named so far. */
  sessions: ReadonlySet<string>
}

export interface InboxRequest {
  op: 'check' | 'wait' | 'ack' | 'test'
  key?: string
  session?: string
  chain?: string[]
  all?: boolean
  max_wait_ms?: number
  listener?: string
  top?: number
  test?: number
}

export interface InboxAnswer {
  /** How many messages are new for the listener; 0 = nothing. */
  new: number
  kind: 'tack' | 'test' | null
  /** The listener the answer is for: what an acknowledgement names. */
  listener: string
  top: number
  test: number
  /** A newer wait of the same listener took this one's place. */
  replaced: boolean
}

/** How an asker was matched to connections. */
export type InboxMatch = 'session' | 'process' | 'user' | 'none'

/** One listener with an open wait, and the connections it was matched to
 *  when it last looked. */
export interface InboxListener { id: string; match: InboxMatch; connections: string[]; waiting_since: string }

export interface InboxDeps {
  connections: () => InboxConnection[]
  /** The order numbers of the user's messages unseen for any of `readers`, or
   *  of every message of the user's when `readers` is null. */
  userMessages: (readers: readonly TackReader[] | null) => number[]
  /** What `listening()` answers may have changed: a wait opened or ended, or
   *  a waiting listener was matched to other connections. */
  listeningChanged?: () => void
  now?: () => number
}

interface Listener {
  told: number
  toldTest: number
  /** What was handed out and not acknowledged yet, and until when it counts
   *  as told. */
  leased: number
  leasedTest: number
  leaseEnds: number
  match: InboxMatch
  connections: string[]
  asked: number
  wait: {
    since: number
    /** Look again: the tacks or the connections changed. */
    again: () => void
    end: (answer: InboxAnswer | null) => void
  } | null
}

const NOTHING = { new: 0, kind: null, top: 0, test: 0, replaced: false } as const

export class Inbox {
  private listeners = new Map<string, Listener>()
  private testSeq = 0
  /** The connections the last test nudge is for; null = every listener. */
  private testFor: ReadonlySet<string> | null = null
  private readonly now: () => number

  constructor(private deps: InboxDeps) { this.now = deps.now ?? Date.now }

  /** The connections an asker speaks for.
   *
   *  A session id some connection's calls have named is the match. Without
   *  one, the asker is matched by process: the connections whose stdio server
   *  was started by one of the asker's ancestors. An asker that names a
   *  session leaves out the connections other sessions have claimed: Codex
   *  runs every thread's hooks and servers under one daemon. */
  match(session: string | undefined, chain: readonly string[] | undefined): { match: InboxMatch; connections: InboxConnection[] } {
    const all = this.deps.connections()
    if (session) {
      const named = all.filter((c) => c.sessions.has(session))
      if (named.length) return { match: 'session', connections: named }
    }
    const ancestors = new Set(chain ?? [])
    const under = all.filter((c) => c.hostProcess !== null && ancestors.has(c.hostProcess) && (!session || c.sessions.size === 0))
    return under.length ? { match: 'process', connections: under } : { match: 'none', connections: [] }
  }

  private listener(id: string): Listener {
    let l = this.listeners.get(id)
    if (!l) {
      if (this.listeners.size >= LISTENER_CAPACITY) this.evict()
      l = { told: 0, toldTest: 0, leased: 0, leasedTest: 0, leaseEnds: 0, match: 'none', connections: [], asked: 0, wait: null }
      this.listeners.set(id, l)
    }
    l.asked = this.now()
    return l
  }

  /** Forget the listener that asked longest ago and is not waiting. It is
   *  told again what it had been told, once, if it ever comes back. */
  private evict(): void {
    let oldest: string | null = null
    for (const [id, l] of this.listeners) {
      if (l.wait === null && (oldest === null || l.asked < this.listeners.get(oldest)!.asked)) oldest = id
    }
    if (oldest !== null) this.listeners.delete(oldest)
  }

  /** Answer one asker now, and lease what is handed out. */
  private look(req: InboxRequest): InboxAnswer {
    const { match, connections } = req.all ? { match: 'user' as const, connections: [] } : this.match(req.session, req.chain)
    // One listener per key, else per host session, else per matched
    // connections: what was told must reach the same record whichever hook
    // of a session asks.
    const id = req.all ? `user:${req.key || 'default'}`
      : req.key ? `key:${req.key}`
        : req.session ? `session:${req.session}`
          : match === 'process' ? `connection:${connections.map((c) => c.id).sort().join(',')}`
            : `process:${req.chain?.[1] ?? ''}`
    const l = this.listener(id)
    const matched = connections.map((c) => c.id)
    const rematched = l.wait !== null && (l.match !== match || l.connections.join() !== matched.join())
    l.match = match
    l.connections = matched
    if (rematched) this.deps.listeningChanged?.()
    const answer: InboxAnswer = { ...NOTHING, listener: id }
    if (match === 'none') return answer
    const leased = this.now() < l.leaseEnds
    const told = leased ? Math.max(l.told, l.leased) : l.told
    const toldTest = leased ? Math.max(l.toldTest, l.leasedTest) : l.toldTest
    const testIsMine = this.testFor === null || connections.some((c) => this.testFor!.has(c.id))
    if (this.testSeq > toldTest && testIsMine) {
      l.leasedTest = this.testSeq; l.leaseEnds = this.now() + NUDGE_LEASE_MS
      return { ...answer, new: 1, kind: 'test', test: this.testSeq }
    }
    const fresh = this.deps.userMessages(req.all ? null : connections.map((c) => ({ connection_id: c.id, client: c.client })))
      .filter((n) => n > told)
    if (fresh.length === 0) return answer
    const top = Math.max(...fresh)
    l.leased = top; l.leaseEnds = this.now() + NUDGE_LEASE_MS
    return { ...answer, new: fresh.length, kind: 'tack', top }
  }

  check(req: InboxRequest): InboxAnswer { return this.look(req) }

  /** Hold the asker until something is new for it. One wait per listener:
   *  a newer one answers the older `replaced`. `gone` resolves when the asker
   *  went away, which is how the app knows a listener stopped listening. */
  wait(req: InboxRequest, gone: Promise<void>): Promise<InboxAnswer> {
    const first = this.look(req)
    if (first.new > 0) return Promise.resolve(first)
    const l = this.listeners.get(first.listener)!
    l.wait?.end({ ...NOTHING, listener: first.listener, replaced: true })
    return new Promise((resolve) => {
      const limit = Math.min(Math.max(req.max_wait_ms ?? INBOX_WAIT_LIMIT_MS, 0), INBOX_WAIT_LIMIT_MS)
      const timer = setTimeout(() => mine.end(null), limit)
      timer.unref?.()
      const mine: NonNullable<Listener['wait']> = {
        since: this.now(),
        again: () => {
          const answer = this.look(req)
          if (answer.new > 0) mine.end(answer)
        },
        end: (answer) => {
          clearTimeout(timer)
          if (l.wait === mine) { l.wait = null; this.deps.listeningChanged?.() }
          resolve(answer ?? { ...NOTHING, listener: first.listener })
        },
      }
      l.wait = mine
      this.deps.listeningChanged?.()
      void gone.then(() => mine.end(null))
    })
  }

  /** The tacks or the connections changed: every open wait looks again. */
  changed(): void {
    for (const l of [...this.listeners.values()]) l.wait?.again()
  }

  /** The command printed the nudge: it is told for good. */
  ack(req: InboxRequest): void {
    const l = req.listener ? this.listeners.get(req.listener) : undefined
    if (!l) return
    if (typeof req.top === 'number' && req.top > l.told) l.told = req.top
    if (typeof req.test === 'number' && req.test > l.toldTest) l.toldTest = req.test
  }

  /** Send a nudge with no message behind it, to prove a hook: to the asker's
   *  own connections when it has any, else to every listener. */
  test(req: InboxRequest): void {
    const { connections } = this.match(req.session, req.chain)
    this.testSeq++
    this.testFor = connections.length ? new Set(connections.map((c) => c.id)) : null
    this.changed()
  }

  /** Who listens: the listeners with an open wait. */
  listening(): InboxListener[] {
    const out: InboxListener[] = []
    for (const [id, l] of this.listeners) if (l.wait) out.push({ id, match: l.match, connections: l.connections, waiting_since: new Date(l.wait.since).toISOString() })
    return out
  }

  /** End every wait: the host is closing. */
  close(): void {
    for (const l of this.listeners.values()) l.wait?.end(null)
  }
}

/** A request body as the inbox takes it, or null. Every field is the
 *  command's, so a shape it never sends is refused, not guessed at. */
export function parseInboxRequest(body: unknown): InboxRequest | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  if (b.op !== 'check' && b.op !== 'wait' && b.op !== 'ack' && b.op !== 'test') return null
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const chain = Array.isArray(b.chain) ? b.chain.filter((v): v is string => typeof v === 'string').slice(0, 32) : undefined
  const req: InboxRequest = { op: b.op, all: b.all === true }
  const key = str(b.key), session = str(b.session), listener = str(b.listener)
  const maxWait = num(b.max_wait_ms), top = num(b.top), test = num(b.test)
  if (key !== undefined) req.key = key
  if (session !== undefined) req.session = session
  if (chain !== undefined) req.chain = chain
  if (listener !== undefined) req.listener = listener
  if (maxWait !== undefined) req.max_wait_ms = maxWait
  if (top !== undefined) req.top = top
  if (test !== undefined) req.test = test
  return req
}

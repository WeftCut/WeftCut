import { describe, it, expect, vi, afterEach } from 'vitest'
import http from 'node:http'

// `mcp/index.ts` reads `app.isPackaged` to decide whether to print the connect
// snippet; packaged keeps the bearer token out of the test output.
vi.mock('electron', () => ({ app: { isPackaged: true, getVersion: () => '0.0.0-test' } }))
// A fixed token, and no <userData> read/write: the real auth store needs a
// userData path and this spec only needs "the right bearer" to be knowable.
vi.mock('./auth.js', () => ({
  loadOrInitAuth: () => ({ token: 'test-token', port: 0 }),
  saveAuth: () => {},
  rotateToken: (a: { token: string; port: number }) => ({ ...a, token: 'next-token' }),
}))

import { CONNECTION_ACTIVITY_PUSH_MS, startMcpHost, type McpHost, type McpHostOptions } from './index'
import type { AgentConnectionSnapshot } from '../../shared/agent-activity'
import type { McpLogDeps, McpLogEntryInput } from './withLog'

type Backend = import('@weftcut/core').Backend

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest-client', version: '9.9.9' },
  },
}

const hosts: McpHost[] = []
const sockets: http.ClientRequest[] = []

afterEach(async () => {
  // Destroy the client side first: an initialize POST is answered with an SSE
  // stream that stays open, so the runner would otherwise wait on it.
  for (const req of sockets.splice(0)) req.destroy()
  for (const host of hosts.splice(0)) await host.close()
  vi.restoreAllMocks()
})

function collector(): { rows: McpLogEntryInput[]; deps: McpLogDeps } {
  const rows: McpLogEntryInput[] = []
  return { rows, deps: { emit: (e) => { rows.push(e) }, currentWorkspace: () => null } }
}

/** Start a host over a backend no lifecycle row ever reaches — only the six
 *  request handlers touch it, and this spec issues no tool calls. */
async function start(deps: McpLogDeps): Promise<{ host: McpHost; port: number }> {
  const host = await startMcpHost({} as Backend, { log: deps })
  hosts.push(host)
  const bind = host.getInfo().bind
  return { host, port: Number(bind.slice(bind.lastIndexOf(':') + 1)) }
}

/** One POST to /mcp, resolved on the response head. The transport answers a
 *  request-bearing POST with an open SSE stream, and every assertion below needs
 *  only the status and the session id it carries. */
function post(
  port: number,
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; sessionId: string | undefined }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        res.resume()
        resolve({ status: res.statusCode ?? 0, sessionId: res.headers['mcp-session-id'] as string | undefined })
      },
    )
    sockets.push(req)
    req.on('error', reject)
    req.end(payload)
  })
}

/** The rows arrive from SDK callbacks a microtask or two behind the HTTP
 *  response, so wait on the row rather than on the reply. */
async function rowWith(rows: McpLogEntryInput[], message: string): Promise<McpLogEntryInput> {
  const deadline = Date.now() + 2000
  let found = rows.find((r) => r.message === message)
  while (!found && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
    found = rows.find((r) => r.message === message)
  }
  expect(found, `no row \`${message}\` in ${JSON.stringify(rows.map((r) => r.message))}`).toBeDefined()
  return found!
}

describe('MCP host lifecycle rows', () => {
  it('records the bind, which no workspace can yet be open for', async () => {
    const { rows, deps } = collector()
    const { port } = await start(deps)

    const bound = await rowWith(rows, `MCP host listening on 127.0.0.1:${port}`)
    expect(bound.level).toBe('info')
    expect(bound.source).toEqual({ kind: 'System' })
    expect(bound.category).toEqual({ kind: 'Mcp' })
  })

  it('records a bad bearer as its own Warn row', async () => {
    const { rows, deps } = collector()
    const { port } = await start(deps)

    const reply = await post(port, INITIALIZE, { authorization: 'Bearer wrong', 'user-agent': 'prober/1' })

    expect(reply.status).toBe(401)
    const rejected = await rowWith(rows, 'MCP request rejected: unauthorized')
    expect(rejected.level).toBe('warn')
    expect(rejected.source).toEqual({ kind: 'System' })
    expect(rejected.details).toMatchObject({ method: 'POST', user_agent: 'prober/1' })
    // The producer owns keeping the credential out of `message`; redact_and_cap
    // only ever sees `details`.
    expect(JSON.stringify(rows)).not.toContain('test-token')
  })

  it('records a disallowed Host distinctly from a bad bearer', async () => {
    const { rows, deps } = collector()
    const { port } = await start(deps)

    // Authenticated, so the 401 gate passes and a transport is built — which is
    // the only reason the Host check runs at all.
    const reply = await post(port, INITIALIZE, { authorization: 'Bearer test-token', host: 'rebind.example' })

    expect(reply.status).toBe(403)
    const rejected = await rowWith(rows, 'MCP request rejected: host not allowed')
    expect(rejected.level).toBe('warn')
    expect(rejected.details).toMatchObject({ error: 'Invalid Host header: rebind.example' })
    expect(rows.some((r) => r.message === 'MCP request rejected: unauthorized')).toBe(false)
  })

  it('names the real client on connect and stays quiet at Info on disconnect', async () => {
    const { rows, deps } = collector()
    const { host, port } = await start(deps)

    const init = await post(port, INITIALIZE, { authorization: 'Bearer test-token' })
    expect(init.sessionId).toBeTruthy()
    // `oninitialized` fires on the notification, not on the initialize request.
    const ack = await post(
      port,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { authorization: 'Bearer test-token', 'mcp-session-id': init.sessionId! },
    )
    expect(ack.status).toBe(202)

    const connected = await rowWith(rows, 'MCP client connected: vitest-client/9.9.9')
    expect(connected.level).toBe('info')
    expect(connected.details).toMatchObject({
      client_info: { name: 'vitest-client', version: '9.9.9' },
      session_id: init.sessionId,
    })

    await host.close()
    const gone = await rowWith(rows, 'MCP client disconnected')
    expect(gone.level).toBe('debug')
    expect(gone.details).toMatchObject({ session_id: init.sessionId })
  })

  it('records a rotation without recording either token', async () => {
    const { rows, deps } = collector()
    const { host } = await start(deps)

    const next = host.resetToken()

    const rotated = await rowWith(rows, 'MCP bearer token rotated')
    expect(rotated.level).toBe('info')
    expect(rotated.source).toEqual({ kind: 'User' })
    const dump = JSON.stringify(rows)
    expect(dump).not.toContain(next)
    expect(dump).not.toContain('test-token')
  })
})

describe('a session whose client is gone is closed by the host', () => {
  // Streamable HTTP ends a session only on the client's DELETE, which a client
  // that exits never sends, so the host judges liveness itself — by the client's
  // SSE stream, and for a client that never opened one, by requests — and closes
  // the session, which fires `onclose` and with it the work-session release.
  // Without this a lost connection holds its work session until the app restarts.
  //
  // The reaper reads `Date.now` and sweeps on `setInterval`; both run on the
  // fake clock, the sockets stay real.
  const WINDOW_MS = 60_000
  const SWEEP_MS = 10
  const GONE = 'MCP client gone: session closed'

  async function startReaped(rows: McpLogEntryInput[], deps: McpLogDeps, reaper: { idleMs: number; graceMs: number }) {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const host = await startMcpHost({} as Backend, { log: deps, sessionReaper: { ...reaper, sweepMs: SWEEP_MS } })
    hosts.push(host)
    const bind = host.getInfo().bind
    const port = Number(bind.slice(bind.lastIndexOf(':') + 1))
    const init = await post(port, INITIALIZE, { authorization: 'Bearer test-token' })
    expect(init.status).toBe(200)
    expect(init.sessionId).toBeTruthy()
    const sessionId = init.sessionId!
    const ping = (id: number) => post(port, { jsonrpc: '2.0', id, method: 'ping' }, { authorization: 'Bearer test-token', 'mcp-session-id': sessionId })
    /** A GET on the session; `drop` destroys its stream as soon as it answers. */
    const get = (accept: string, drop: boolean) => new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'GET', headers: { authorization: 'Bearer test-token', 'mcp-session-id': sessionId, accept } }, (res) => {
        const status = res.statusCode ?? 0
        if (drop) { res.destroy(); resolve(status); return }
        res.resume(); res.on('end', () => resolve(status))
      })
      sockets.push(req)
      req.on('error', reject)
      req.end()
    })
    /** Moves the clock past `ms` until the reaper's row is there: a socket's
     *  close may reach the host a turn after the client saw it. */
    const goneAfter = async (ms: number) => vi.waitFor(() => {
      vi.advanceTimersByTime(ms + SWEEP_MS)
      const gone = rows.find((r) => r.message === GONE)
      expect(gone).toBeDefined()
      return gone!
    })
    return { sessionId, ping, get, goneAfter }
  }

  afterEach(async () => {
    for (const req of sockets.splice(0)) req.destroy()
    for (const host of hosts.splice(0)) await host.close()
    vi.useRealTimers()
  })

  it('a client that never opened a stream and went idle is closed, with a row saying why', async () => {
    const { rows, deps } = collector()
    const s = await startReaped(rows, deps, { idleMs: WINDOW_MS, graceMs: WINDOW_MS })
    vi.advanceTimersByTime(WINDOW_MS - SWEEP_MS)
    expect(rows.some((r) => r.message === GONE)).toBe(false)

    const gone = await s.goneAfter(WINDOW_MS)
    expect(gone.level).toBe('info')
    expect(gone.details).toMatchObject({ session_id: s.sessionId, reason: 'idle' })
    // `onclose` ran: the ordinary disconnect row followed, and the session id is
    // refused from here on.
    await vi.waitFor(() => expect(rows.some((r) => r.message === 'MCP client disconnected')).toBe(true))
    expect((await s.ping(2)).status).toBe(400)
  })

  it('a client that keeps making requests is never judged gone', async () => {
    const { rows, deps } = collector()
    const s = await startReaped(rows, deps, { idleMs: WINDOW_MS, graceMs: WINDOW_MS })
    // A ping every half window, for four windows.
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(WINDOW_MS / 2)
      expect((await s.ping(10 + i)).status).toBe(200)
    }
    expect(rows.some((r) => r.message === GONE)).toBe(false)
    // The reaper was sweeping all along: silence is judged.
    expect((await s.goneAfter(WINDOW_MS)).details).toMatchObject({ session_id: s.sessionId, reason: 'idle' })
  })

  it('a GET the transport refuses does not make the session look alive', async () => {
    // A GET without the SSE `Accept` is answered 406 and never becomes a
    // stream. Counting it as one would pin the session "streaming" forever and
    // nothing could judge the client gone — the failure this reaper exists for.
    const { rows, deps } = collector()
    const s = await startReaped(rows, deps, { idleMs: WINDOW_MS, graceMs: WINDOW_MS })
    expect(await s.get('application/json', false)).toBe(406)
    const gone = await s.goneAfter(WINDOW_MS)
    expect(gone.details).toMatchObject({ session_id: s.sessionId, reason: 'idle' })
  })

  it('a client whose stream dropped and then went silent is closed, the row naming the stream', async () => {
    // The headline case: an SDK client that exits takes its SSE stream with it
    // and sends nothing more.
    const { rows, deps } = collector()
    const s = await startReaped(rows, deps, { idleMs: 60 * WINDOW_MS, graceMs: WINDOW_MS })
    expect(await s.get('text/event-stream', true)).toBe(200)
    const gone = await s.goneAfter(WINDOW_MS)
    expect(gone.details).toMatchObject({ session_id: s.sessionId, reason: 'stream_closed' })
  })

  it('a client whose stream dropped but who keeps making requests is not judged gone either', async () => {
    const { rows, deps } = collector()
    const s = await startReaped(rows, deps, { idleMs: WINDOW_MS, graceMs: WINDOW_MS })
    // Open the standalone stream, then drop its socket: the session's stream is now `closed`.
    expect(await s.get('text/event-stream', true)).toBe(200)
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(WINDOW_MS / 2)
      expect((await s.ping(20 + i)).status).toBe(200)
    }
    expect(rows.some((r) => r.message === GONE)).toBe(false)
    // Silence after the dropped stream is judged, and named for the stream.
    expect((await s.goneAfter(WINDOW_MS)).details).toMatchObject({ session_id: s.sessionId, reason: 'stream_closed' })
  })
})

describe('the inbox beside /mcp (ADR 0193)', () => {
  const AUTH = { authorization: 'Bearer test-token' }

  /** A host whose tacks hold the user's messages `written`, each for every agent. */
  async function startWithTacks(written: number[], more: McpHostOptions = {}): Promise<{ host: McpHost; port: number }> {
    const tsHost = { agent: { tacks: { userMessages: () => written }, end: () => {} }, actor: { subscribe: () => () => {} } }
    const host = await startMcpHost({} as Backend, { log: collector().deps, getTsHost: () => tsHost as never, ...more })
    hosts.push(host)
    const bind = host.getInfo().bind
    return { host, port: Number(bind.slice(bind.lastIndexOf(':') + 1)) }
  }

  /** One POST to /inbox. Resolves with the answer, or never while a wait is held. */
  function ask(port: number, body: unknown, headers: Record<string, string> = AUTH): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body)
      const req = http.request({ host: '127.0.0.1', port, path: '/inbox', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }))
      })
      sockets.push(req)
      req.on('error', reject)
      req.end(payload)
    })
  }

  /** A stdio server started by `hostProcess` connects and finishes its handshake. */
  async function connect(port: number, hostProcess: string): Promise<void> {
    const init = await post(port, INITIALIZE, { ...AUTH, 'x-weftcut-host-process': hostProcess })
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...AUTH, 'mcp-session-id': init.sessionId! })
  }

  const until = (what: () => boolean): Promise<void> => vi.waitFor(() => expect(what()).toBe(true), { timeout: 5_000 })

  it('opens to the MCP bearer and to nothing else, on the loopback Host only', async () => {
    const { port } = await startWithTacks([])
    expect((await ask(port, { op: 'check' }, {})).status).toBe(401)
    expect((await ask(port, { op: 'check' }, { authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await ask(port, { op: 'check' }, { ...AUTH, host: 'rebind.example' })).status).toBe(403)
    expect((await ask(port, { op: 'read' })).status).toBe(400)
    expect((await ask(port, { op: 'check' })).status).toBe(200)
  })

  it('tells the hook of the host that started a connection, and no other, then not again', async () => {
    const { port } = await startWithTacks([1])
    await connect(port, 'host:1')
    const mine = { op: 'check', session: 's', chain: ['hook:1', 'host:1'] }
    expect((await ask(port, { op: 'check', session: 't', chain: ['hook:2', 'host:2'] })).body).toMatchObject({ new: 0 })
    const told = (await ask(port, mine)).body
    expect(told).toMatchObject({ new: 1, kind: 'tack' })
    expect((await ask(port, { op: 'ack', listener: told.listener, top: told.top })).status).toBe(200)
    expect((await ask(port, mine)).body).toMatchObject({ new: 0 })
  })

  it('holds a wait until the tacks change', async () => {
    const written: number[] = []
    const { host, port } = await startWithTacks(written)
    await connect(port, 'host:1')
    const wait = ask(port, { op: 'wait', session: 's', chain: ['hook:1', 'host:1'] })
    await until(() => host.inboxListening().length === 1)
    // The panel's view of it: that connection hears new tacks while the wait is open.
    expect(host.connectionSnapshot().connections.map((c) => c.listening)).toEqual([true])
    written.push(1)
    host.tacksChanged()
    expect((await wait).body).toMatchObject({ new: 1 })
    expect(host.inboxListening()).toEqual([])
    expect(host.connectionSnapshot().connections.map((c) => c.listening)).toEqual([false])
  })

  it('sees a listener stop listening when its command is killed', async () => {
    const { host, port } = await startWithTacks([])
    await connect(port, 'host:1')
    void ask(port, { op: 'wait', session: 's', chain: ['hook:1', 'host:1'] }).catch(() => {})
    await until(() => host.inboxListening().length === 1)
    sockets.at(-1)!.destroy()
    await until(() => host.inboxListening().length === 0)
  })

  it('matches a hook by the host session a tool call named, with no process to go by', async () => {
    const { port } = await startWithTacks([1])
    // A connection made by URL: no stdio server, so no host process.
    const init = await post(port, INITIALIZE, AUTH)
    const session = { ...AUTH, 'mcp-session-id': init.sessionId! }
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)
    const hook = { op: 'check', session: 'thread-1', chain: ['hook:1', 'host:1'] }
    expect((await ask(port, hook)).body).toMatchObject({ new: 0 })
    await post(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_project', arguments: {}, _meta: { sessionId: 'thread-1' } } }, session)
    expect((await ask(port, hook)).body).toMatchObject({ new: 1, listener: 'session:thread-1' })
  })

  it('pushes the connections as a client connects, listens, stops listening and leaves', async () => {
    const pushed: AgentConnectionSnapshot[] = []
    const written: number[] = []
    const { host, port } = await startWithTacks(written, { onConnectionsChanged: (s) => pushed.push(s) })
    const last = () => pushed.at(-1)
    await connect(port, 'host:1')
    await until(() => last()?.connections.length === 1)
    expect(last()!.connections[0]).toMatchObject({ client: 'vitest-client', listening: false })

    const wait = ask(port, { op: 'wait', session: 's', chain: ['hook:1', 'host:1'] })
    await until(() => last()?.connections[0]?.listening === true)
    written.push(1)
    host.tacksChanged()
    await wait
    await until(() => last()?.connections[0]?.listening === false)

    await host.close()
    expect(last()).toMatchObject({ available: false, connections: [] })
    // Each push says something the one before it did not.
    for (let i = 1; i < pushed.length; i++) expect(pushed[i]).not.toEqual(pushed[i - 1])
  })

  it('pushes a busy client\'s activity at most once a window, the latest time included', async () => {
    const pushed: Array<{ at: number; snapshot: AgentConnectionSnapshot }> = []
    const { port } = await startWithTacks([], { onConnectionsChanged: (snapshot) => pushed.push({ at: Date.now(), snapshot }) })
    const init = await post(port, INITIALIZE, AUTH)
    const session = { ...AUTH, 'mcp-session-id': init.sessionId! }
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)
    await until(() => pushed.at(-1)?.snapshot.connections.length === 1)
    const connected = pushed.length
    let lastSentAt = 0
    for (let i = 0; i < 5; i++) {
      lastSentAt = Date.now()
      await post(port, { jsonrpc: '2.0', id: 10 + i, method: 'ping' }, session)
    }
    await until(() => pushed.length > connected && Date.parse(pushed.at(-1)!.snapshot.connections[0]!.last_activity_at) >= lastSentAt)
    // Timers never fire early; the clock reads whole milliseconds.
    for (let i = connected; i < pushed.length; i++) expect(pushed[i]!.at - pushed[i - 1]!.at).toBeGreaterThanOrEqual(CONNECTION_ACTIVITY_PUSH_MS - 1)
  })

  it('says a connection is open until it closes', async () => {
    const { host, port } = await startWithTacks([])
    const init = await post(port, INITIALIZE, AUTH)
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...AUTH, 'mcp-session-id': init.sessionId! })
    await until(() => host.connected(init.sessionId!))
    await host.close()
    expect(host.connected(init.sessionId!)).toBe(false)
  })
})

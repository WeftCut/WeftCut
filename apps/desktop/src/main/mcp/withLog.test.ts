import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { withLog, elideLarge, type McpLogDeps, type McpLogEntryInput } from './withLog'
import { buildMcpServer, handleCallTool, mcpCommitObserver } from './server'
import { MCP_TOOL_DEFS } from '../state/mcp-commands'
import { MOTIF_TOOL_DEFS } from './motifToolDefs'
import { HYBRID_TOOLS, MOTIF_TOOLS } from './mutationTools'
import { createActor } from '../state/actor'
import { createMediaImporter } from '../state/mediaImport'
import { HISTORY_SUMMARY } from '../state/history-labels'
import { uuidV7Gen } from '../state/ids'
import { blankProject } from '../state/model'
import { mediaItemTemplate } from '../state/mutations/media'
import { root } from '../state/__tests__/fixtures/project'
import { SLOW_OP_MS } from '../../shared/tuning'

// The Rust-catalog reads are the fourth tool route, and the native module is not
// loadable under Vitest — their names come from the committed catalog snapshot
// instead, read at test time so a regenerated catalog flows into this gate.
const RUST_TOOLS = (
  JSON.parse(readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')) as { tools: Array<{ name: string }> }
).tools.map((t) => t.name)

/** Every tool the funnel can be asked for. Derived from the DEFINITION tables
 *  plus the two unadvertised sets, not from the name sets alone: `MOTIF_TOOLS`
 *  and `MCP_TOOLS` are projections that can lag their defs, and
 *  `preview_motif` is exactly that case — advertised by `MOTIF_TOOL_DEFS`,
 *  a member of no set. Deriving from what the catalog ADVERTISES is what makes
 *  "a new tool cannot escape this sweep" true. */
const EVERY_TOOL = [...new Set([
  ...MCP_TOOL_DEFS.map((d) => d.name),
  ...MOTIF_TOOL_DEFS.map((d) => d.name),
  ...MOTIF_TOOLS, ...HYBRID_TOOLS, ...RUST_TOOLS,
])].sort()

function collector(currentWorkspace: () => string | null = () => null) {
  const entries: McpLogEntryInput[] = []
  const deps: McpLogDeps = { emit: (e) => { entries.push(e) }, currentWorkspace }
  return { entries, deps }
}

function detailsOf(entry: McpLogEntryInput): Record<string, unknown> {
  return entry.details as Record<string, unknown>
}

/** A TS host over a real (empty) actor with every compute stubbed to reject:
 *  the coverage sweep only needs each tool to REACH its route, and a rejection
 *  proves instrumentation exactly as well as a success. `compute` overrides the
 *  arms a test needs to SUCCEED through — the hybrid cases, whose point is a
 *  commit landing while another call is in flight. */
function tsHostStub(compute: Record<string, unknown> = {}) {
  const idGen = uuidV7Gen()
  const actor = createActor({ initial: blankProject(idGen, 'log'), idGen, clock: () => '<TS>' })
  const reject = vi.fn(async () => { throw new Error('compute stub') })
  const hybridDeps = {
    actor,
    compute: { probeMedia: reject, hashMediaSource: reject, parseSubtitles: reject, synthesizeSpeechCompute: reject, analyzeShotsFloor: reject, reduceShotReport: reject, shotDefaultOpts: reject, ...compute },
    enqueueDerivatives: vi.fn(async () => {}),
    enqueueWorkspaceCopy: vi.fn(async () => {}),
    workspaceDir: () => null,
    readFile: () => '',
    statPath: () => ({ kind: 'file' as const, readable: true }),
    snapshotComposition: () => root(actor.snapshot()),
  }
  return {
    actor, hybridDeps, mediaImporter: createMediaImporter(hybridDeps),
    mcpCall: (name: string, argsJson: string) => actor.mcpCall(name, argsJson),
    motifTool: () => [],
    beginAgentSessionSlot: () => {},
  } as any
}

/** Rust-route stand-in. `callToolJson` defaults to a refusal envelope, so a
 *  `rust` tool that reaches the backend settles the same way an unroutable one
 *  does; pass an ok envelope to exercise the success branch. */
function fakeBackend(callToolJson = '{"ok":false,"error":{"code":"invalid_params","message":"stub"}}') {
  return {
    mcpCallTool: async () => callToolJson,
    mcpReadResource: async () => '{"ok":true,"result":{"contents":[]}}',
    mcpCatalog: async () => '{"tools":[{"name":"ping"}],"resources":[{"uri":"project://compiled"}]}',
    mcpListPrompts: async () => '[]',
    mcpGetPrompt: async () => '{"ok":true,"result":{"messages":[]}}',
  } as any
}

/** The production `tools/call` funnel behind the decorator. */
function decoratedCallTool(deps: McpLogDeps, backend = fakeBackend()) {
  const ts = tsHostStub()
  const handler = withLog('tools/call', async (req: { params: { name: string; arguments: Record<string, unknown> } }) =>
    handleCallTool(backend, () => ts, req.params.name, req.params.arguments), deps)
  return async (name: string, args: Record<string, unknown> = {}) => {
    await handler({ params: { name, arguments: args } }, undefined).catch(() => { /* the Err branch is a valid outcome here */ })
  }
}

/** The `tools/call` handler a real session registers — production wiring, so the
 *  `observe` seam under test is `buildMcpServer`'s own and not a copy. Returns
 *  the pending promise so a caller can leave two calls in flight. */
function sessionCallTool(deps: McpLogDeps, ts: ReturnType<typeof tsHostStub>) {
  const registered = spyRegistrations()
  buildMcpServer(fakeBackend(), { log: deps, getTsHost: () => ts })
  const handler = registered.get(CallToolRequestSchema)!
  return (name: string, args: Record<string, unknown> = {}) =>
    handler({ params: { name, arguments: args } }, undefined).catch(() => { /* the Err branch is a valid outcome here */ })
}

/** Opaque black — a colour layer's one required non-time arg. */
const BLACK = { r: 0, g: 0, b: 0, a: 1 }

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('every MCP tool reaches the LogBus', () => {
  it('each tool in the union produces exactly one Mcp row naming itself', async () => {
    // Canary for the derivation above: this tool belongs to no name set, so a
    // union rebuilt from the sets alone silently stops covering it.
    expect(EVERY_TOOL).toContain('preview_motif')
    // The clock never reaches the slow-op threshold, so a call is one row
    // however long the runner takes; the slow path has its own cases below.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (const name of EVERY_TOOL) {
      const { entries, deps } = collector()
      await decoratedCallTool(deps)(name)
      expect(entries.length, name).toBe(1)
      expect(entries[0].category.kind, name).toBe('Mcp')
      expect(entries[0].source, name).toEqual({ kind: 'Agent', client: 'mcp' })
      expect(detailsOf(entries[0]).tool, name).toBe(name)
      expect(entries[0].op_id, name).toBeUndefined()
    }
  })
})

/** The six schemas `buildMcpServer` must register, keyed to the request the spy
 *  drives each one with. Keying by schema (not by call order) keeps the SDK's
 *  own constructor-time registrations — ping, cancellation — out of the count. */
const HANDLER_SPECS: Array<[unknown, string, Record<string, unknown>]> = [
  [ListToolsRequestSchema, 'tools/list', {}],
  [CallToolRequestSchema, 'ping', { name: 'ping', arguments: {} }],
  [ListResourcesRequestSchema, 'resources/list', {}],
  [ReadResourceRequestSchema, 'resources/read', { uri: 'project://compiled' }],
  [ListPromptsRequestSchema, 'prompts/list', {}],
  [GetPromptRequestSchema, 'prompts/get', { name: 'edit_plan' }],
]

/** Record every `(schema, handler)` pair `buildMcpServer` registers. Recording
 *  the handlers, not just counting the calls: a test that only counted
 *  `setRequestHandler` calls would pass against an unwrapped handler. */
function spyRegistrations(): Map<unknown, (req: unknown, extra: unknown) => Promise<unknown>> {
  const registered = new Map<unknown, (req: unknown, extra: unknown) => Promise<unknown>>()
  vi.spyOn(Server.prototype, 'setRequestHandler').mockImplementation(((schema: unknown, handler: never) => {
    registered.set(schema, handler)
  }) as never)
  return registered
}

describe('all six request handlers are decorated', () => {
  it('every schema is registered and every registered handler emits', async () => {
    // A frozen clock keeps every handler under the slow-op threshold: one row each.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const registered = spyRegistrations()
    const { entries, deps } = collector()
    buildMcpServer(fakeBackend(), { log: deps })

    for (const [schema, expectedTool, params] of HANDLER_SPECS) {
      const handler = registered.get(schema)
      expect(handler, expectedTool).toBeTypeOf('function')
      const before = entries.length
      await handler!({ params }, undefined).catch(() => {})
      expect(entries.length - before, expectedTool).toBe(1)
      // `details.tool` is the tool name for tools/call and the method for the
      // other five — either way it names the handler that emitted.
      expect(detailsOf(entries[before]).tool, expectedTool).toBe(expectedTool)
    }
  })

  it('the source names the client that opened the session; the full payload rides in details', async () => {
    vi.spyOn(Server.prototype, 'getClientVersion').mockReturnValue({ name: 'claude-code', version: '1.2.3' })
    const registered = spyRegistrations()
    const { entries, deps } = collector()
    buildMcpServer(fakeBackend(), { log: deps })
    await registered.get(ListToolsRequestSchema)!({ params: {} }, undefined).catch(() => {})
    expect(detailsOf(entries[0]).client_info).toEqual({ name: 'claude-code', version: '1.2.3' })
    expect(entries[0].source).toEqual({ kind: 'Agent', client: 'claude-code' })
  })

  it('a session that has not initialized omits client_info rather than writing undefined', async () => {
    const { entries, deps } = collector()
    await decoratedCallTool(deps)('ping')
    expect('client_info' in detailsOf(entries[0])).toBe(false)
  })
})

describe('level follows the tool route', () => {
  it("a mutation is the user's business: Info", async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const track = root(ts.actor.snapshot()).tracks[0].id
    const handler = withLog('tools/call', async (req: { params: { name: string; arguments: Record<string, unknown> } }) =>
      handleCallTool(fakeBackend(), () => ts, req.params.name, req.params.arguments), deps)
    await handler({ params: { name: 'add_layers', arguments: { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] } } }, undefined)
    expect(entries[0].level).toBe('info')
    expect(entries[0].message).toBe('MCP: add_layers')
    expect(typeof detailsOf(entries[0]).duration_ms).toBe('number')
  })

  it("a rust-routed read stays out of the user's way: Debug", async () => {
    const { entries, deps } = collector()
    await decoratedCallTool(deps, fakeBackend('{"ok":true,"result":{"content":[]}}'))('ping')
    expect(entries[0].level).toBe('debug')
    expect(entries[0].message).toBe('MCP: ping')
  })

  it('a read-shaped tool on the ts route still logs at Info — routing decides, not write-ness', async () => {
    const { entries, deps } = collector()
    await decoratedCallTool(deps)('export_captions', { format: 'srt' })
    expect(entries[0].level).toBe('info')
  })

  it('an op slow enough to need a Started row is Info even on the read route', async () => {
    vi.useFakeTimers()
    const { entries, deps } = collector()
    let release = (): void => {}
    const gate = new Promise<void>((r) => { release = r })
    // transcribe_clip routes 'rust' — Debug when quick, but a multi-second
    // transcription is what the user is waiting on, so both rows promote.
    const pending = withLog('tools/call', async () => { await gate; return {} }, deps)({ params: { name: 'transcribe_clip', arguments: {} } }, undefined)
    await vi.advanceTimersByTimeAsync(SLOW_OP_MS)
    release()
    await pending
    expect(entries.map((e) => e.level)).toEqual(['info', 'info'])
  })

  it('a refusal is Error whatever the route, and carries the refusal code', async () => {
    // A refusal is an `isError` RESULT, not a throw — the row must not read it
    // as a success.
    const { entries, deps } = collector()
    await decoratedCallTool(deps)('add_layers', {})
    expect(entries[0].level).toBe('error')
    expect(detailsOf(entries[0]).error).toMatchObject({ code: 'invalid_params' })
    expect((detailsOf(entries[0]).error as { message: string }).message).toContain('layers')
  })

  it('a cancelled clip-compute job is not an Error: info, and the row says cancelled', async () => {
    const { entries, deps } = collector()
    const cancelled = { isError: true, content: [{ type: 'text', text: 'Cancelled' }], structuredContent: { code: 'cancelled', message: 'Cancelled' } }
    await withLog('tools/call', async () => cancelled, deps)({ params: { name: 'describe_clip', arguments: {} } }, undefined)
    expect(entries[0].level).not.toBe('error')
    expect(entries[0].message).toContain('(cancelled)')
    expect(detailsOf(entries[0])).toMatchObject({ cancelled: true })
    expect(detailsOf(entries[0]).error).toBeUndefined()
  })

  it('a throw is Error too, and carries the JSON-RPC number when the throw has one', async () => {
    const { entries, deps } = collector()
    const boom = Object.assign(new Error('boom'), { code: -32603 })
    await withLog('tools/call', async () => { throw boom }, deps)({ params: { name: 'ping', arguments: {} } }, undefined).catch(() => {})
    expect(entries[0].level).toBe('error')
    expect(detailsOf(entries[0]).error).toMatchObject({ code: -32603, message: 'boom' })
  })

  it('reads, prompts and lists name their target in the message', async () => {
    const { entries, deps } = collector()
    await withLog('resources/read', async () => ({}), deps)({ params: { uri: 'project://tracks' } }, undefined)
    await withLog('prompts/get', async () => ({}), deps)({ params: { name: 'edit_plan' } }, undefined)
    await withLog('tools/list', async () => ({}), deps)({ params: {} }, undefined)
    expect(entries.map((e) => [e.level, e.message])).toEqual([
      ['debug', 'MCP read: project://tracks'],
      ['debug', 'MCP prompt: edit_plan'],
      ['debug', 'MCP list: tools/list'],
    ])
  })
})

describe('slow ops are one op, fast ops are one row', () => {
  it('an op still running at the threshold gets a Started row grouped with its result', async () => {
    vi.useFakeTimers()
    const { entries, deps } = collector()
    let release = (): void => {}
    const gate = new Promise<void>((r) => { release = r })
    const pending = withLog('tools/call', async () => { await gate; return {} }, deps)({ params: { name: 'add_track', arguments: {} } }, undefined)

    await vi.advanceTimersByTimeAsync(SLOW_OP_MS - 1)
    expect(entries).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(entries).toHaveLength(1)
    expect(entries[0].op_state).toEqual({ state: 'Started' })

    release()
    await pending
    expect(entries).toHaveLength(2)
    expect(entries[1].op_id).toBe(entries[0].op_id)
    expect(entries[1].op_state).toEqual({ state: 'Ok' })
    expect(detailsOf(entries[1]).duration_ms as number).toBeGreaterThanOrEqual(SLOW_OP_MS)
  })

  it('an op that crossed a workspace switch is one standalone row, not an orphaned pair', async () => {
    vi.useFakeTimers()
    let workspace = 'C:/ws/before'
    const { entries, deps } = collector(() => workspace)
    let release = (): void => {}
    const gate = new Promise<void>((r) => { release = r })
    const pending = withLog('tools/call', async () => { await gate; return {} }, deps)({ params: { name: 'add_track', arguments: {} } }, undefined)

    await vi.advanceTimersByTimeAsync(SLOW_OP_MS)
    workspace = 'C:/ws/after'
    release()
    await pending
    // The Started landed in the bus that install() has since dropped; the
    // terminal row must not claim to group under it.
    expect(entries[1].op_id).toBeUndefined()
    expect(entries[1].op_state).toBeUndefined()
    expect(entries[1].message).toContain('crossed a workspace switch')
  })
})

describe('oversized args are elided before the payload leaves TS', () => {
  it("a 40 KB file body keeps the row under Rust's 4 KB cap with its revision intact", async () => {
    const { entries, deps } = collector()
    const html = 'x'.repeat(40 * 1024)
    await decoratedCallTool(deps)('update_motif_files', {motif_id:'draft',expected_revision:'revision',files:[{path:'index.html',text:html}]})

    const details = detailsOf(entries[0])
    expect(JSON.stringify(details).length).toBeLessThan(4096)
    expect(details.tool).toBe('update_motif_files')
    const args = details.args as {expected_revision:string;files:Array<{path:string;text:unknown}>}
    expect(args.expected_revision).toBe('revision')
    expect(args.files[0]!.text).toEqual({ omitted: true, bytes: 40 * 1024, sha256_8: expect.stringMatching(/^[0-9a-f]{8}$/) })
  })

  it("the threshold is bytes, not code units, and the caller's args survive the walk", () => {
    // 300 CJK characters are 900 UTF-8 bytes — under the 512-byte limit only if
    // the walk measures `.length`.
    const args = { note: '字'.repeat(300), nested: [{ keep: 'short' }] }
    const elided = elideLarge(args) as { note: Record<string, unknown>; nested: Array<Record<string, unknown>> }
    expect(elided.note).toMatchObject({ omitted: true, bytes: 900 })
    expect(elided.nested[0]).toEqual({ keep: 'short' })
    expect(typeof args.note).toBe('string')
  })
})

describe('a mutation row reads the way the history panel does', () => {
  it('carries the change summary and the label key that translates it', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const call = sessionCallTool(deps, ts)
    const track = root(ts.actor.snapshot()).tracks[0].id
    await call('add_layers', { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] })

    // Asserted against the panel's OWN read, not an English literal: the row has
    // to track the label table rather than hold a second copy of it.
    const op = ts.actor.historyView(1).ops[0]
    expect(entries[0].message).toBe(op.summary)
    expect(entries[0].i18n_key).toBe(op.label_key)
    expect(entries[0].level).toBe('info')
    // The tool name survives in details — it is what a filter keys on once the
    // message stops being mechanical.
    expect(detailsOf(entries[0]).tool).toBe('add_layers')
    // One commit needs no count; the message already stands for it.
    expect('commits' in detailsOf(entries[0])).toBe(false)
  })

  it('a templated summary carries its interpolation values too', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    await sessionCallTool(deps, ts)('set_role_gain', { role: 'music', gain_db: -3 })
    expect(entries[0].i18n_key).toBe('history.audio.set_role_gain')
    expect(entries[0].i18n_args).toEqual({ role: 'music' })
  })

  it('a call that commits twice names the last change and counts them', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    // No MCP tool commits twice any more (add_layers spawns inside its one
    // commit), so the host route does: a track, then the layer the agent asked for.
    const inner = ts.mcpCall
    ts.mcpCall = (name: string, argsJson: string) => { inner('add_track', '{}'); return inner(name, argsJson) }
    const track = root(ts.actor.snapshot()).tracks[0].id
    await sessionCallTool(deps, ts)('add_layers', { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] })
    expect(entries[0].message).toBe(HISTORY_SUMMARY.layerAdd.text)
    expect(entries[0].i18n_key).toBe(HISTORY_SUMMARY.layerAdd.key)
    expect(detailsOf(entries[0]).commits).toBe(2)
    expect(detailsOf(entries[0]).tool).toBe('add_layers')
  })

  it('a commit that never reached history keeps its summary and no key', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const call = sessionCallTool(deps, ts)
    const track = root(ts.actor.snapshot()).tracks[0].id
    await call('add_layers', { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] })
    await call('undo')
    // undo broadcasts an unrecorded ChangeEvent: real user-facing text, but no
    // history entry to read a key off — and the op_id match is what stops it
    // borrowing the key of the entry still sitting on top of the stack.
    expect(entries[1].message).toBe('Undo')
    expect(entries[1].i18n_key).toBeUndefined()
  })

  it('a call that commits nothing keeps the mechanical line', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const call = sessionCallTool(deps, ts)
    await call('add_layers', {}) // refused before any commit
    await call('export_captions', { format: 'srt' }) // a read that happens to route 'ts'
    expect(entries.map((e) => [e.level, e.message])).toEqual([
      ['error', 'MCP: add_layers'],
      ['info', 'MCP: export_captions'],
    ])
  })
})

describe('the commit window is closed before the first await', () => {
  it('a commit that lands after an await is not attributed', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const observed: McpLogDeps = { ...deps, observe: mcpCommitObserver(() => ts) }
    const track = root(ts.actor.snapshot()).tracks[0].id
    // Stands in for the shape the landmine in withLog.ts warns about: the 'ts'
    // route's commit moved behind an await. The window has closed by then, so
    // the row falls back — this test is what fails if that ever happens for real.
    const late = withLog('tools/call', async (req: { params: { name: string; arguments: Record<string, unknown> } }) => {
      await Promise.resolve()
      return handleCallTool(fakeBackend(), () => ts, req.params.name, req.params.arguments)
    }, observed)
    await late({ params: { name: 'add_layers', arguments: { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] } } }, undefined)

    expect(ts.actor.historyView(1).ops[0].label_key).toBe(HISTORY_SUMMARY.layerAdd.key) // the commit did happen
    expect(entries[0].message).toBe('MCP: add_layers')
    expect(entries[0].i18n_key).toBeUndefined()
  })

  it('two interleaved calls never claim each other\'s commit', async () => {
    const { entries, deps } = collector()
    const ts = tsHostStub()
    const observed: McpLogDeps = { ...deps, observe: mcpCommitObserver(() => ts) }
    const track = root(ts.actor.snapshot()).tracks[0].id
    let release = (): void => {}
    const gate = new Promise<void>((r) => { release = r })
    const route = (req: { params: { name: string; arguments: Record<string, unknown> } }) =>
      handleCallTool(fakeBackend(), () => ts, req.params.name, req.params.arguments)
    // `slow` commits after `quick` has come and gone, so the only way a row can
    // name the wrong change is a window left open across an await.
    const slow = withLog('tools/call', async (req: { params: { name: string; arguments: Record<string, unknown> } }) => { await gate; return route(req) }, observed)
    const quick = withLog('tools/call', route, observed)

    const pending = slow({ params: { name: 'add_track', arguments: {} } }, undefined)
    await quick({ params: { name: 'add_layers', arguments: { layers: [{ track_id: track, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: BLACK } }] } } }, undefined)
    release()
    await pending

    expect(entries.map((e) => [detailsOf(e).tool, e.message])).toEqual([
      ['add_layers', HISTORY_SUMMARY.layerAdd.text],
      ['add_track', 'MCP: add_track'],
    ])
  })
})

describe('hybrids keep the mechanical line — a wrong attribution is worse', () => {
  it('two overlapping hybrid commits stay with their own tools', async () => {
    const { entries, deps } = collector()
    let release = (): void => {}
    const gate = new Promise<void>((r) => { release = r })
    const parsed = JSON.stringify({ cues: [{ start_us: 0, end_us: 1_000_000, text: 'hi' }], simplified: false })
    // Both calls park on ONE gate, so their commits really do land while the
    // other call is still in flight.
    const sub = '00000000-0000-0000-0000-0000000000cc'
    const ts = tsHostStub({
      parseSubtitles: async () => { await gate; return parsed },
      probeMedia: async () => { await gate; return JSON.stringify(mediaItemTemplate(uuidV7Gen()(), 'Video', 1_000_000)) },
      hashMediaSource: async () => 'h',
    })
    ts.actor.dispatch('add_media_item', { media: mediaItemTemplate(sub, 'Subtitle', null) })
    const call = sessionCallTool(deps, ts)

    const both = Promise.all([
      call('apply_subtitles', { media_id: sub }),
      call('import_media', { paths: ['C:/media/clip.mp4'] }),
    ])
    release()
    await both

    // Both calls committed while the other was in flight...
    expect(Object.keys(ts.actor.snapshot().media_pool)).toHaveLength(2)
    expect(ts.actor.historyView(10).ops.map((o: { label_key: string }) => o.label_key))
      .toContain(HISTORY_SUMMARY.trackAddCaption.key)
    // ...and neither row borrowed one. Keyed by tool rather than by arrival: the
    // two settle one microtask apart and the order is not the property here.
    expect(entries).toHaveLength(2)
    const rows = new Map(entries.map((e) => [detailsOf(e).tool as string, e]))
    for (const tool of ['apply_subtitles', 'import_media']) {
      expect(rows.get(tool)!.message, tool).toBe(`MCP: ${tool}`)
      expect(rows.get(tool)!.i18n_key, tool).toBeUndefined()
    }
  })
})

describe('logging can never break a call', () => {
  it('a throwing emit still returns the tool result', async () => {
    const boom: McpLogDeps = { emit: () => { throw new Error('no bus') }, currentWorkspace: () => null }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await withLog('tools/call', async () => ({ ok: true }), boom)({ params: { name: 'ping', arguments: {} } }, undefined)
    expect(out).toEqual({ ok: true })
    expect(errors).toHaveBeenCalled()
  })

  it('a handler that throws synchronously closes the window instead of leaking it', async () => {
    const { deps } = collector()
    let closes = 0
    const observed: McpLogDeps = { ...deps, observe: () => ({ close: () => { closes++; return null } }) }
    const sync = withLog('tools/call', () => { throw new Error('sync boom') }, observed)
    await expect(sync({ params: { name: 'add_track', arguments: {} } }, undefined)).rejects.toThrow('sync boom')
    expect(closes).toBe(1)
  })

  it('a throwing observe seam leaves the call and its row intact', async () => {
    const { entries, deps } = collector()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const observed: McpLogDeps = { ...deps, observe: () => { throw new Error('no actor') } }
    const out = await withLog('tools/call', async () => ({ ok: true }), observed)({ params: { name: 'add_track', arguments: {} } }, undefined)
    expect(out).toEqual({ ok: true })
    expect(entries[0].message).toBe('MCP: add_track')
    expect(errors).toHaveBeenCalled()
  })
})

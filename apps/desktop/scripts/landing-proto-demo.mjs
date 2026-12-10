// PROTOTYPE — throwaway, see `src/renderer/agent/landingProto.ts`.
//
// Plays the agent for the landing-signal prototype: connects to a running app
// (started with --remote-debugging-port) as an MCP client named "Claude Code"
// and commits edits, so the entrances and the edge chip can be watched
// without a real agent.
//
//   node scripts/landing-proto-demo.mjs --cdp <port> scene    # a two-minute timeline, baseline reset
//   node scripts/landing-proto-demo.mjs --cdp <port> session  # begin (and end) a work session
//   node scripts/landing-proto-demo.mjs --cdp <port> near     # edit a clip near the start
//   node scripts/landing-proto-demo.mjs --cdp <port> far      # edit a clip near the end
//   node scripts/landing-proto-demo.mjs --cdp <port> delete   # ripple-delete a clip in the middle
//   node scripts/landing-proto-demo.mjs --cdp <port> burst    # five edits across the film, 400 ms apart
//
// `scene` puts its project under --scratch (default: the OS temp folder).
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { parseArgs } from 'node:util'

const { values: opt, positionals: [command = 'near'] } = parseArgs({
  allowPositionals: true,
  options: { cdp: { type: 'string' }, scratch: { type: 'string' }, client: { type: 'string', default: 'Claude Code' } },
})
if (!opt.cdp) throw new Error('--cdp <port> of the running app')

const S = 1_000_000
const pw = await import('@playwright/test')
const browser = await (pw.chromium ?? pw.default.chromium).connectOverCDP(`http://127.0.0.1:${opt.cdp}`)
let page = null
for (const p of browser.contexts()[0].pages()) {
  if (await p.locator('.dock-workspace, .agent-mode-shell, .startup-screen').count().catch(() => 0)) page = p
}
if (!page) throw new Error('no editor window found')

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
const info = await page.evaluate(() => window.api.mcp.getInfo())
const client = new Client({ name: opt.client, version: '1.0' })
await client.connect(new StreamableHTTPClientTransport(new URL(info.url), {
  requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } },
}))
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args })
  if (r.isError) throw new Error(`${name}: ${r.content?.map(c => c.text).join(' ')}`)
  return r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? 'null')
}
const read = async (uri) => JSON.parse((await client.readResource({ uri })).contents[0].text)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

/** Every layer of the root timeline, in time order. */
async function layers() {
  const view = await read('project://tracks')
  const tracks = view?.tracks ?? view
  return tracks.flatMap(t => (t.layers ?? []).map(l => ({ ...l, track_id: t.track_id ?? t.id })))
    .sort((a, b) => a.t_start_us - b.t_start_us)
}
const idOf = (l) => l.layer_id ?? l.id
/** The layer playing nearest `fraction` of the way through the film. */
async function layerAt(fraction) {
  const all = await layers()
  const end = Math.max(...all.map(l => l.t_end_us))
  const at = end * fraction
  return all.reduce((best, l) => (Math.abs((l.t_start_us + l.t_end_us) / 2 - at) < Math.abs((best.t_start_us + best.t_end_us) / 2 - at) ? l : best))
}
/** An edit that changes how the clip plays: another colour. */
const dim = (l) => {
  const c = () => 60 + Math.floor(Math.random() * 140)
  return call('update_layer_params', { layer_id: idOf(l), patch: { kind: 'Color', color: { r: c(), g: c(), b: c(), a: 255 } } })
}

if (command === 'scene') {
  const scratch = opt.scratch ?? path.join(os.tmpdir(), 'weftcut-landing-proto')
  fs.mkdirSync(scratch, { recursive: true })
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(4, 14)
  const made = await call('create_project', { name: `landing-${stamp}`, parent_folder: scratch, width: 1280, height: 720, fps: { num: 30, den: 1 } })
  await sleep(1500)
  const view = await read('project://tracks')
  const tracks = view?.tracks ?? view
  const aRoll = tracks.find(t => t.role === 'ARoll') ?? tracks[0]
  // Twenty colours no two alike: clips of one colour play the same, and the
  // review would match a displaced one with its twin.
  const colour = (i) => {
    const h = (i * 18) / 60, x = Math.round(150 * (1 - Math.abs((h % 2) - 1)))
    const [r, g, b] = [[150, x, 0], [x, 150, 0], [0, 150, x], [0, x, 150], [x, 0, 150], [150, 0, x]][Math.floor(h) % 6]
    return { r: r + 50, g: g + 50, b: b + 50, a: 255 }
  }
  await call('add_layers', {
    layers: Array.from({ length: 20 }, (_, i) => ({
      ...(aRoll?.track_id ? { track_id: aRoll.track_id } : {}),
      t_start_us: i * 6 * S, t_end_us: (i + 1) * 6 * S, label: `Shot ${i + 1}`, content: { kind: 'color', color: colour(i) },
    })),
  })
  // Leave and come back: the review baseline becomes what is on disk, so the
  // scene itself wears no marks.
  await call('create_project', { name: `landing-scratch-${stamp}`, parent_folder: scratch, width: 640, height: 360, fps: { num: 30, den: 1 } })
  await call('open_project', { path: made.dir })
  console.log(`scene ready: ${made.dir}`)
} else if (command === 'session') {
  // A work session, as a real agent begins one: the app turns to the agent
  // view (Return to editor leaves it), and from then on the ruler shows
  // changed ranges. Ended at once; the second call is for an audit that holds
  // the first.
  await call('begin_agent_session', { reason: 'landing prototype' })
  const r = await call('end_agent_session', {}).catch(() => null)
  if (r?.ended === false) await call('end_agent_session', {}).catch(() => {})
} else if (command === 'near') {
  await dim(await layerAt(0.08))
} else if (command === 'far') {
  await dim(await layerAt(0.9))
} else if (command === 'delete') {
  const l = await layerAt(0.5)
  await call('delete_layers', { layer_ids: [idOf(l)], ripple: true })
} else if (command === 'burst') {
  for (const f of [0.05, 0.3, 0.55, 0.75, 0.95]) { await dim(await layerAt(f)); await sleep(400) }
} else {
  throw new Error(`unknown command ${command}`)
}
await client.close()
await browser.close()

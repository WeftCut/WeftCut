// `analyze_clips` through the host: every item of `clips` reaches Rust with the
// slice its own id names, and an item whose source file is gone carries that
// refusal for Rust to answer in its place instead of refusing the whole call.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { handleCallTool } from './server'
import { createActor } from '../state/actor'
import { uuidV7Gen } from '../state/ids'
import { blankProject } from '../state/model'
import { root } from '../state/__tests__/fixtures/project'

const RUST_CATALOG = readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')
const HELD = '00000000-0000-0000-0000-0000000000a1'
const GONE = '00000000-0000-0000-0000-0000000000a2'
const NOWHERE = '00000000-0000-7000-8000-00000000dead'

function setup() {
  const idGen = uuidV7Gen()
  const actor = createActor({ initial: blankProject(idGen, 'clips'), idGen, clock: () => '<TS>' })
  for (const id of [HELD, GONE]) actor.dispatch('add_media', { id, kind: 'Video', duration_us: 6_000_000 })
  const track = root(actor.snapshot()).tracks[0]!.id
  const add = actor.dispatch('add_layer', { track, kind: 'video', media: HELD, src_in_us: 1_000_000, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 3_000_000 })
  if (!add.ok) throw new Error(JSON.stringify(add.error))
  const sent: Array<Record<string, unknown>> = []
  const backend = {
    mcpCatalog: async () => RUST_CATALOG,
    mcpCallTool: vi.fn(async (_name: string, argsJson: string) => {
      sent.push(JSON.parse(argsJson) as Record<string, unknown>)
      return JSON.stringify({ ok: true, result: { content: [{ type: 'text', text: '{"clips":[]}' }] } })
    }),
  }
  const ts = {
    actor,
    mcpCall: (name: string, argsJson: string) => actor.mcpCall(name, argsJson),
    motifTool: () => [], handleInvoke: async () => null, start: () => {}, stop: () => {},
    poolFiles: { settle: async (m: { id: string }) => (m.id === GONE ? 'missing' : 'present') },
  }
  return { backend, ts, sent, layerId: add.value as string }
}

describe('analyze_clips through the MCP host', () => {
  it('gives each clip its own slice and marks the one whose source is missing', async () => {
    const h = setup()
    const out = await handleCallTool(h.backend as never, () => h.ts as never, 'analyze_clips', {
      clips: [{ layer_id: h.layerId }, { media_id: GONE }, { media_id: HELD }, { layer_id: NOWHERE }],
    })
    expect((out as { isError?: boolean }).isError).toBeFalsy()
    const [args] = h.sent
    const clips = args!.clips as Array<{ layer?: { id: string } | null; media?: { id: string } | null; unheld?: string }>
    expect(clips[0]).toMatchObject({ layer: { id: h.layerId }, media: { id: HELD } })
    expect(clips[0]!.unheld).toBeUndefined()
    expect(clips[1]).toMatchObject({ layer: null, media: { id: GONE }, unheld: expect.stringContaining('is missing') })
    expect(clips[2]).toMatchObject({ layer: null, media: { id: HELD } })
    // An id nothing holds goes through bare: Rust owns the not-found refusal.
    expect(clips[3]).toMatchObject({ layer: null, media: null })
    expect(clips[3]!.unheld).toBeUndefined()
  })

  it('refuses a call without clips before Rust runs', async () => {
    const h = setup()
    const out = await handleCallTool(h.backend as never, () => h.ts as never, 'analyze_clips', { media_id: HELD }) as { isError?: boolean; content: Array<{ text: string }> }
    expect(out.isError).toBe(true)
    expect(out.content[0]!.text).toContain('clips')
    expect(h.sent).toEqual([])
  })
})

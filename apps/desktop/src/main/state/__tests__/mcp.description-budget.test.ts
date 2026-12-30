import { EXPORT_TOOL_DEFS } from "../../mcp/exportTools";
// apps/desktop/src/main/state/__tests__/mcp.description-budget.test.ts
// The context budget of the advertised MCP catalog — the one number an agent
// pays on every session before it has done anything.
//
// `tools/list` is read whole into the model's context by every MCP client, so
// each description and every nested schema `description` is a standing cost,
// paid per session, per client, by every agent that connects. Unguarded,
// descriptions restate docs/mcp.md and one another and the catalog grows by
// tens of kilobytes; this suite is what stops it.
//
// The bar is a budget, not a style: a description says what the tool does,
// when to pick it over its siblings, the non-obvious argument semantics and
// the return shape. The long form — mechanics, rationale, every refusal's
// story — lives in docs/mcp.md (human) and in the error messages themselves
// (agent, at the moment it matters). See "Tool description quality" there.
//
// Same catalog construction as mcp.catalog-bijection.test.ts: the Rust
// snapshot plus the TS-owned tables, exactly what ListTools returns.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { MCP_TOOL_DEFS, type ToolAnnotations } from '../mcp-commands'
import { MOTIF_TOOL_DEFS } from '../../mcp/motifToolDefs'
import { mergeMcpCatalog } from '../../mcp/mcpCatalog'

const rust = JSON.parse(readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')) as {
  tools: Array<{ name: string; description: string; input_schema?: unknown; inputSchema?: unknown; annotations?: Record<string, unknown> }>
}
const merged = mergeMcpCatalog(
  rust.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: (t.inputSchema ?? t.input_schema) as Record<string, unknown>, annotations: t.annotations as ToolAnnotations | undefined })),
  [...MCP_TOOL_DEFS, ...MOTIF_TOOL_DEFS, ...EXPORT_TOOL_DEFS],
)

/** Per-tool description ceiling, in characters. */
const DESCRIPTION_CAP = 700
/** Tools whose contract genuinely does not fit the default — a two-target
 *  geometry, a ripple's refusal list, an engine-selection rule. Adding a name
 *  here is a review decision, not a way past the gate: the list is capped too
 *  (`COMPLEX_LIMIT`). */
const COMPLEX_CAP = 1100
const COMPLEX: ReadonlySet<string> = new Set([
  'add_effect', 'add_transition', 'update_transition', 'update_composition', 'update_layer_params',
  'delete_layers', 'move_layers', 'move_layers_to_composition', 'create_group',
  'remove_pauses', 'detect_pauses', 'analyze_clips', 'extract_clip_audio', 'transcribe_clip', 'describe_clip',
  'get_param_track',
  // Three tools' contracts in one (ADR 0074).
  'update_keyframe',
])
/** Most names `COMPLEX` may hold. Raising it is a second, visible edit: the
 *  long form belongs in docs/mcp.md, so a growing list means descriptions are
 *  absorbing it. */
const COMPLEX_LIMIT = 17
/** A nested schema `description` is a hint on one field, not a second essay. */
const PROPERTY_DESCRIPTION_CAP = 260
/** The tools array in compact UTF-8 JSON — descriptions,
 *  schemas and annotations. A raise is a review decision that names what the
 *  bytes bought: an enum, a return shape, a meaning on a property an agent acts
 *  on as it types the argument, in place of prose it would learn by trial. The
 *  way down is merging over-granular families and cutting prose that restates
 *  the schema, not trimming meaning.
 *
 *  The 2026-11 surface cutover took the catalog from 124 tools at about
 *  157,000 B to 98 tools at 148,294 B. The cap stays where it was, about 6.5 %
 *  above that: the new size plus 10 % (163,123 B) would raise it.
 *
 *  Raised by 1,000 B for `show_walkthrough`: pointing the user at the app's own
 *  controls is a capability no other tool carries. Raised by 1,300 B for
 *  `analyze_rhythm`: tempo, bar lines and seamless joins of a whole track,
 *  which no onset list gives. Raised by 1,600 B for
 *  `analyze_composition_shots` and the shot sheet: the edit's shots with
 *  their lengths, and every shot on one image in place of a frame read per
 *  shot. */
const CATALOG_BYTE_BUDGET = 161_900

function compact(v: unknown): string { return JSON.stringify(v) }

describe('MCP catalog context budget', () => {
  it('keeps every tool description under its cap', () => {
    const over = merged
      .map((t) => ({ name: t.name, len: (t.description ?? '').length, cap: COMPLEX.has(t.name) ? COMPLEX_CAP : DESCRIPTION_CAP }))
      .filter((r) => r.len > r.cap)
    expect(over, 'descriptions over budget (name, length, cap)').toEqual([])
  })

  it('keeps the complex allowlist within its limit, naming only advertised tools', () => {
    expect(COMPLEX.size).toBeLessThanOrEqual(COMPLEX_LIMIT)
    const names = new Set(merged.map((t) => t.name))
    for (const n of COMPLEX) expect(names.has(n), `${n} is allowlisted but not advertised`).toBe(true)
  })

  it('keeps every nested property description short', () => {
    const over: string[] = []
    const walk = (s: unknown, path: string): void => {
      if (s === null || typeof s !== 'object') return
      if (Array.isArray(s)) { s.forEach((v, i) => walk(v, `${path}[${i}]`)); return }
      const o = s as Record<string, unknown>
      if (path.includes('.') && typeof o.description === 'string' && o.description.length > PROPERTY_DESCRIPTION_CAP) {
        over.push(`${path} (${o.description.length})`)
      }
      for (const [k, v] of Object.entries(o)) if (k !== 'description' && k !== 'enum') walk(v, `${path}.${k}`)
    }
    for (const t of merged) walk(t.inputSchema, t.name)
    expect(over).toEqual([])
  })

  it('advertises no schema envelope an agent never reads', () => {
    const noisy: string[] = []
    const walk = (s: unknown, path: string): void => {
      if (s === null || typeof s !== 'object') return
      if (Array.isArray(s)) { s.forEach((v, i) => walk(v, `${path}[${i}]`)); return }
      const o = s as Record<string, unknown>
      for (const k of ['$schema', 'title', 'format']) if (k in o) noisy.push(`${path}.${k}`)
      if ('default' in o && o.default === null) noisy.push(`${path}.default`)
      for (const [k, v] of Object.entries(o)) if (k !== 'properties') walk(v, `${path}.${k}`)
      // `properties` values are schemas; their KEYS may legitimately be named `format` etc.
      const props = o.properties as Record<string, unknown> | undefined
      if (props) for (const [k, v] of Object.entries(props)) walk(v, `${path}.${k}`)
    }
    for (const t of merged) walk(t.inputSchema, t.name)
    expect(noisy).toEqual([])
  })

  it('every advertised property carries a description — the schema, not the prose, teaches a field', () => {
    // A field without one is learned by failing calls (`edge`, `param_key`, the
    // position record). Pinned to zero, Rust-sourced schemas included
    // (schemars carries the doc comments).
    const bare: string[] = []
    const walk = (s: unknown, path: string): void => {
      if (s === null || typeof s !== 'object') return
      const o = s as Record<string, unknown>
      const props = o.properties as Record<string, Record<string, unknown>> | undefined
      if (props) {
        for (const [k, v] of Object.entries(props)) {
          if (typeof v.description !== 'string' || v.description.trim() === '') bare.push(`${path}.${k}`)
          walk(v, `${path}.${k}`)
        }
      }
      if (o.items) walk(o.items, `${path}[]`)
      if (o.additionalProperties && typeof o.additionalProperties === 'object') walk(o.additionalProperties, `${path}.*`)
      for (const alt of ['oneOf', 'anyOf', 'allOf'] as const) for (const v of (o[alt] as unknown[] | undefined) ?? []) walk(v, path)
    }
    for (const t of merged) walk(t.inputSchema, t.name)
    expect(bare).toEqual([])
  })

  it('fits the whole catalog in the byte budget', () => {
    // Count annotations and array punctuation, excluding the protocol envelope.
    const tools = merged.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }))
    const bytes = Buffer.byteLength(compact(tools), 'utf8')
    const largest = tools
      .map((t) => ({ name: t.name, bytes: Buffer.byteLength(compact(t), 'utf8') }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 10)
      .map((t) => `${t.name}: ${t.bytes}`)
      .join('\n')
    expect(bytes, `catalog is ${bytes}/${CATALOG_BYTE_BUDGET} UTF-8 bytes; largest tools:\n${largest}`).toBeLessThanOrEqual(CATALOG_BYTE_BUDGET)
  })
})

import { describe, it, expect } from 'vitest'
import { routeMcpTool, HYBRID_TOOLS, MOTIF_TOOLS } from './mutationTools'
import { MCP_TOOLS } from '../state/mcp-commands'
import { OPEN_COMPANION } from './companionTool'
import { SHOW_WALKTHROUGH } from './editorUi'
import { handleCallTool } from './server'

describe('routeMcpTool', () => {
  it('routes ported mutations + reads to ts', () => {
    for (const t of ['add_layers', 'set_keyframe', 'undo', 'get_param_track', 'export_captions'])
      expect(routeMcpTool(t), t).toBe('ts')
  })
  it('routes import_media + apply_subtitles + synthesize_speech to the native-compute → TS-write hybrid', () => {
    expect(routeMcpTool('import_media')).toBe('hybrid')
    expect(routeMcpTool('apply_subtitles')).toBe('hybrid')
    expect(routeMcpTool('synthesize_speech')).toBe('hybrid')
  })
  it('routes the MCP motif tools to the motif route', () => {
    for (const t of ['list_motifs', 'read_motif', 'create_motif', 'update_motif_files', 'export_motif', 'delete_motif', 'install_motif'])
      expect(routeMcpTool(t), t).toBe('motif')
  })
  it('the approval, project-copy and trust channels are the renderer\'s, never MCP motif tools (ME8, ADR 0046)', () => {
    for (const t of ['update_project_motif', 'publish_motif', 'list_motif_proposals', 'approve_motif_proposal', 'reject_motif_proposal', 'list_motif_versions', 'restore_motif_version', 'delete_library_motif', 'rename_library_motif', 'project_trust_summary', 'trust_project', 'untrust_project', 'dismiss_project_trust']) {
      expect(MOTIF_TOOLS.has(t), t).toBe(false)
      expect(routeMcpTool(t), t).not.toBe('motif')
    }
  })
  it('preview_motif stays rust (special-cased capture in server.ts)', () => {
    expect(routeMcpTool('preview_motif')).toBe('rust')
  })
  it('routes the live rust-native tools to rust', () => {
    // Link reads come from project://links, not an MCP tool.
    for (const t of ['compare_frames', 'detect_pauses', 'transcribe_clip'])
      expect(routeMcpTool(t), t).toBe('rust')
  })
  it('routes the TS-owned hybrid defs to the hybrid orchestrator (Rust compute + TS writes)', () => {
    expect(routeMcpTool('apply_subtitles')).toBe('hybrid')
    expect(routeMcpTool('auto_split_by_shot')).toBe('hybrid')
    expect(routeMcpTool('remove_pauses')).toBe('hybrid')
  })
  it('the hybrid tools with a TS-owned def are apply_subtitles, auto_split_by_shot and remove_pauses (the rest are Rust-catalog-sourced)', () => {
    // import_media / synthesize_speech advertise via the Rust catalog, so they
    // are NOT in MCP_TOOLS. The three whose defs are TS-owned — they must merge
    // into the catalog from the TS side — are the only overlap.
    const TS_OWNED = new Set(['apply_subtitles', 'auto_split_by_shot', 'remove_pauses'])
    for (const t of HYBRID_TOOLS) {
      expect(MCP_TOOLS.has(t), t).toBe(TS_OWNED.has(t))
    }
  })
})

describe('single-writer invariant through the dispatcher', () => {
  it('every TS-def tool but a TS-owned hybrid is served by the TS actor and never reaches the Rust backend', async () => {
    // TS-owned hybrids compute in Rust by design; the companion link and the
    // walkthrough are the host's own answers, given before any actor; the
    // composition's shots read the sources' shot reports and frames from Rust
    // and write nothing.
    const owned = [...MCP_TOOLS].filter((t) => !HYBRID_TOOLS.has(t) && t !== OPEN_COMPANION && t !== SHOW_WALKTHROUGH && t !== 'analyze_composition_shots')
    const touched: string[] = []
    const backend = new Proxy({}, { get: (_, key) => { touched.push(String(key)); return async () => { throw new Error('the Rust backend was reached') } } })
    const served: string[] = []
    const host = { mcpCall: (name: string) => { served.push(name); return { ok: true, result: { content: [] } } } }
    for (const t of owned) await handleCallTool(backend as never, () => host as never, t, {})
    expect(served).toEqual(owned)
    expect(touched).toEqual([])
  })
})

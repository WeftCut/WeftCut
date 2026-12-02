import { test, expect, type Page } from '@playwright/test'
import { launchApp, newProject, tmpDir } from './helpers/driver'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// add_motif is a PURE TS recorded mutation. This drives it end-to-end through
// BOTH surfaces (renderer command bridge + MCP actor.mcpCall) and asserts a
// Motif layer lands. The shared TS motif catalog (src/shared/motifs/catalog.ts)
// resolves the built-in `countdown` on the main side. (Motif rendering/export is
// independently covered by motif-preview/motif-export/motif-capture specs.)

interface Summary {
  root_id: string
  compositions: Record<string, { tracks: Array<{ id: string; layers: Array<{ id: string; params: { kind: string; motif_id?: string } }> }> }>
}
/// The root's timeline — where every channel driven here lands.
const rootOf = (s: Summary) => s.compositions[s.root_id]!
const invoke = <T = unknown>(page: Page, cmd: string, args: Record<string, unknown> = {}) =>
  page.evaluate(([c, a]) => (window as any).api.backend.invoke(c, a), [cmd, args] as const) as Promise<T>
const layerCount = (s: Summary) => rootOf(s).tracks.reduce((n, t) => n + t.layers.length, 0)
const motifLayers = (s: Summary) =>
  rootOf(s).tracks.flatMap((t) => t.layers).filter((l) => l.params.kind === 'Motif')

test('TS actor: renderer add_motif (no track) lands a Motif layer + undo/redo', async () => {
  const ws = tmpDir('wc-motif-flip-')
  const { app, page } = await launchApp()
  try {
    await page.waitForFunction(() => !!(window as any).api?.backend?.invoke, undefined, { timeout: 30_000 })

    await invoke(page, 'project_new_workspace', { parentFolder: ws, name: 'motif', width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 })
    expect(layerCount(await invoke<Summary>(page, 'project_summary'))).toBe(0)

    // add_motif with no trackId → the TS mutation mints an Overlay track THEN a
    // Motif layer (the two-commit).
    await invoke(page, 'add_motif', { motifId: 'countdown', tStartUs: 0 })
    const afterAdd = await invoke<Summary>(page, 'project_summary')
    expect(layerCount(afterAdd)).toBe(1)
    const motifs = motifLayers(afterAdd)
    expect(motifs.length).toBe(1)
    // The catalog resolved the built-in countdown (id stamped into the layer params).
    expect(motifs[0]!.params.motif_id).toBe('countdown')

    // It is a recorded mutation: undo removes the layer, redo restores it.
    await invoke(page, 'project_undo')
    expect(layerCount(await invoke<Summary>(page, 'project_summary'))).toBe(0)
    await invoke(page, 'project_redo')
    expect(motifLayers(await invoke<Summary>(page, 'project_summary')).length).toBe(1)
  } finally {
    await app.close()
  }
})

test('TS actor: MCP add_layers returns the layer id + the summary reflects a Motif layer', async () => {
  const ws = tmpDir('wc-motif-mcp-')
  const { app, page } = await launchApp()
  try {
    await page.waitForFunction(() => !!(window as any).api?.backend?.invoke, undefined, { timeout: 30_000 })
    // Create a project and enter the editor, as the user would: MCP project
    // tools refuse while the app is on its start screen.
    await newProject(page, { parentFolder: ws, name: 'motif-mcp', canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 } })

    // The endpoint and token as the app itself reports them to its own UI.
    const info = (await page.evaluate(() => (window as any).api.mcp.getInfo())) as { url: string; bearer_token: string }
    const transport = new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } })
    const client = new Client({ name: 'e2e', version: '0.0.0' })
    await client.connect(transport)
    try {
      // add_layers via the TS actor.mcpCall path (no track_id → a fresh track + Motif layer).
      const res = await client.callTool({ name: 'add_layers', arguments: { layers: [{ t_start_us: 0, t_end_us: 5_000_000, content: { kind: 'motif', motif_id: 'countdown' } }] } })
      const content = res.content as Array<{ type: string; text?: string }>
      expect(content[0]!.type).toBe('text')
      // The answer lists the placed layers; the first `layer_id` is the new layer.
      const record = (JSON.parse(content[0]!.text ?? '{}') as { layers: Array<{ layer_id?: string }> }).layers[0] ?? {}
      expect(record.layer_id && record.layer_id.length).toBeTruthy()

      // The `project://tracks` state view (served by the TS MCP host) reflects a
      // Motif layer, its envelope naming the Motif it plays.
      const after = await client.readResource({ uri: 'project://tracks' })
      type WireTrack = { layers: Array<{ layer_id: string; kind: string; motif_id?: string }> }
      const rows = JSON.parse((after.contents[0] as { text: string }).text) as WireTrack[]
      const motifs = rows.flatMap((t) => t.layers).filter((l) => l.kind === 'Motif')
      expect(motifs.length).toBe(1)
      expect(motifs[0]!.motif_id).toBe('countdown')
      // The returned record names the LAYER id, present in the project.
      expect(motifs.some((l) => l.layer_id === record.layer_id)).toBe(true)
    } finally {
      await client.close()
    }
  } finally {
    await app.close()
  }
})

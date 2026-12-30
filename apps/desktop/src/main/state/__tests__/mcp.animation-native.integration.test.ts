import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tempDir } from '../../testing/tempDir'
import { createActor } from '../actor'
import { blankProject } from '../model'
import { seededGen } from '../ids'
import { serializeProject } from '../serialize'
import { libraryMotifs } from './fixtures/motifs'
import { root } from './fixtures/project'

const nativePath = fileURLToPath(new URL('../../../../native/index.js', import.meta.url))
/** One probe: a cold Node start that loads the addon and initialises a backend. */
const PROBE_MS = 20_000
const nativeAvailable = (() => {
  try { createRequire(import.meta.url)(nativePath); return true } catch { return false }
})()

function probe(input: unknown) {
  const work = tempDir('weftcut-animation-export-')
  // Isolate native runtime lifetime from Vitest. This calls the same native
  // audio-conform preflight used before video encoding, with no user media.
  return spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { Backend } = require(process.argv[1]);
    const backend = new Backend(process.argv[2], process.argv[2], () => {});
    (async () => {
      await backend.init();
      console.log(await backend.invoke('ensure_export_audio_conform', JSON.stringify({ project: JSON.parse(fs.readFileSync(0, 'utf8')) })));
      process.exit(0);
    })().catch(e => { console.error(e.message); process.exit(1); });
  `, nativePath, work], { input: JSON.stringify(input), encoding: 'utf8', timeout: PROBE_MS, windowsHide: true })
}

describe.skipIf(!nativeAvailable)('MCP-authored animation crosses the native export seam', () => {
  it('passes native audio preflight with a project Motif that has no layer version', () => {
    const idGen = seededGen()
    const actor = createActor({ initial: blankProject(idGen, 'Synthetic graphic'), idGen, motifs: libraryMotifs(), clock: () => '2025-01-01T00:00:00.000Z' })
    const added = actor.mcpCall('add_layers', JSON.stringify({ layers: [
      { t_start_us: 0, t_end_us: 2_000_000, content: { kind: 'motif', motif_id: 'countdown' } },
    ] }))
    expect(added.ok, JSON.stringify(added)).toBe(true)
    const project = actor.snapshot()
    const layer = root(project).tracks.flatMap(t => t.layers)[0]!
    expect(layer.params).toMatchObject({ kind: 'Motif', motif_id: 'countdown' })
    expect(layer.params).not.toHaveProperty('motif_version')

    const result = probe(serializeProject(project))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('[]')
  }, PROBE_MS + 5_000)

  it('accepts generated keyframe UUIDs and reproduces the former export error with a custom id', () => {
    const idGen = seededGen()
    const actor = createActor({ initial: blankProject(idGen, 'Synthetic animation'), idGen, clock: () => '2025-01-01T00:00:00.000Z' })
    const added = actor.command('add_text_layer', { content: 'Example', tStartUs: 0, durationUs: 2_000_000 })
    if (!added.ok) throw new Error('setup failed')
    const result = actor.mcpCall('set_param_track', JSON.stringify({ layer_id: added.value, param_key: 'opacity', track: {
      mode: 'Keyframed', value: [{ t_us: 0, value: 0 }, { t_us: 1_000_000, value: 1 }],
    } }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const project = structuredClone(serializeProject(actor.snapshot()))
    const good = probe(project)
    expect(good.status, good.stderr).toBe(0)
    expect(good.stdout).toContain('[]')
    const params = actor.snapshot().compositions[actor.snapshot().root_id]!.tracks.flatMap(t => t.layers)[0]!.params
    if (!('opacity' in params) || params.opacity.mode !== 'Keyframed') throw new Error('missing keyframes')
    const corrupt = JSON.parse(JSON.stringify(project).replace(params.opacity.value[0]!.id, 'invalid-example-key'))
    const bad = probe(corrupt)
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('UUID parsing failed')
  }, 2 * PROBE_MS + 5_000)
})

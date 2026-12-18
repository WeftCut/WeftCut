// The playback engine is built to outlive this app's shell: it must stay
// buildable without N-API, and its decode layer without a graphics API. Cargo
// accepts any dependency that compiles, so the layers are held here.
//
// Cargo.lock lists every dependency a crate can have, dev-only and other-OS
// ones included, so this is stricter than any one build.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const lock = readFileSync(new URL('../native/Cargo.lock', import.meta.url), 'utf8')
const native = new URL('../native/', import.meta.url)

const direct = new Map()
for (const block of lock.split('[[package]]').slice(1)) {
  const name = block.match(/^name = "(.+)"$/m)[1]
  const list = block.match(/^dependencies = \[\n([\s\S]*?)^\]/m)?.[1] ?? ''
  const names = [...list.matchAll(/"([^" ]+)/g)].map((match) => match[1])
  direct.set(name, [...(direct.get(name) ?? []), ...names])
}

/** Everything `crate` reaches, each with the path that reaches it. */
function reachable(crate) {
  assert.ok(direct.has(crate), `${crate} is not in Cargo.lock`)
  const paths = new Map([[crate, [crate]]])
  for (const [name, path] of paths) {
    for (const next of direct.get(name) ?? []) {
      if (!paths.has(next)) paths.set(next, [...path, next])
    }
  }
  paths.delete(crate)
  return paths
}

/** What `crate` builds with on any system: no dev or build dependencies. */
function normalDependencies(crate) {
  const manifest = readFileSync(new URL(`${crate}/Cargo.toml`, native), 'utf8')
  const names = new Set()
  for (const section of manifest.split(/^(?=\[)/m)) {
    const table = section.match(/^\[(?:target\..+\.)?dependencies(?:\.([A-Za-z0-9_-]+))?\]\n/)
    if (!table) continue
    if (table[1]) names.add(table[1])
    else for (const match of section.matchAll(/^([A-Za-z0-9_-]+)\s*=/gm)) names.add(match[1])
  }
  return names
}

const NAPI = /^napi(-|$)/
const WGPU = /^wgpu(-|$)/
const FFMPEG = /^ffmpeg-(next|sys-next)$/
const OURS = /^weftcut(-|$)/

for (const [crate, forbidden] of [
  ['weftcut-color', [OURS, NAPI, WGPU, FFMPEG]],
  ['weftcut-playback', [NAPI, WGPU, FFMPEG]],
  ['weftcut-video', [NAPI, FFMPEG]],
  ['weftcut-media', [NAPI, WGPU]],
  ['weftcut-engine', [NAPI, FFMPEG]],
  // The LGPL libraries load with the optional decode addon only (docs/licensing.md).
  ['weftcut', [FFMPEG]],
]) {
  test(`${crate} stays clear of ${forbidden.map((rule) => rule.source).join(', ')}`, () => {
    for (const [name, path] of reachable(crate)) {
      assert.ok(!forbidden.some((rule) => rule.test(name)), path.join(' → '))
    }
  })
}

test('the decode addon links both, so the rules above can fail', () => {
  const names = [...reachable('weftcut-native-decode').keys()]
  for (const rule of [NAPI, FFMPEG]) assert.ok(names.some((name) => rule.test(name)), rule.source)
})

test('the host owns the worker stack and no other crate depends on it', () => {
  const host = reachable('weftcut-host')
  assert.ok(host.has('weftcut-engine'), 'weftcut-host does not reach weftcut-engine')
  assert.ok([...host.keys()].some((name) => FFMPEG.test(name)), 'weftcut-host does not reach FFmpeg')
  assert.ok(host.has('serde_json'), 'weftcut-host does not reach serde_json')
  for (const crate of direct.keys()) {
    if (!crate.startsWith('weftcut-') || crate === 'weftcut-host') continue
    assert.ok(!reachable(crate).has('weftcut-host'), `${crate} reaches weftcut-host`)
  }
})

test('planner crates have no normal project adapter or JSON dependency', () => {
  for (const crate of ['video', 'engine', 'playback', 'color']) {
    const dependencies = normalDependencies(crate)
    assert.ok(!dependencies.has('weftcut-project'), `${crate} normally depends on weftcut-project`)
    assert.ok(!dependencies.has('serde_json'), `${crate} normally depends on serde_json`)
  }
})

test('only the host normally depends on the project adapter', () => {
  for (const crate of ['eval', 'conversion', 'decode', 'reaper', 'd3d', 'playback', 'video', 'color', 'media', 'engine', 'project']) {
    assert.ok(!normalDependencies(crate).has('weftcut-project'), `${crate} normally depends on weftcut-project`)
  }
  assert.ok(normalDependencies('host').has('weftcut-project'), 'host does not normally depend on weftcut-project')
})

test('the project adapter stays clear of GPU, FFmpeg and napi crates', () => {
  const manifest = readFileSync(new URL('project/Cargo.toml', native), 'utf8')
  assert.doesNotMatch(manifest, /^(?:wgpu|ffmpeg-(?:next|sys-next)|napi(?:-[^\s=]+)?)\s*=/m)
  assert.doesNotMatch(manifest, /features\s*=\s*\[[^\]]*"wgpu"/)
})

// ADR 0199 names these edges. A new one changes the rule there first.
test('the playback crates depend on each other only as ADR 0199 says', () => {
  for (const [crate, expected] of [
    ['eval', []],
    ['color', []],
    ['playback', ['eval']],
    ['video', ['color', 'eval', 'playback']],
    ['media', ['color', 'd3d']],
    ['engine', ['color', 'd3d', 'playback', 'video']],
    ['project', ['video']],
    ['host', ['color', 'd3d', 'engine', 'media', 'playback', 'project', 'video']],
  ]) {
    const ours = [...normalDependencies(crate)].filter((name) => OURS.test(name)).sort()
    assert.deepEqual(ours, expected.map((name) => `weftcut-${name}`), `${crate}/Cargo.toml`)
  }
})

test('only the project adapter reads schema_version', () => {
  const sources = (crate) => {
    const src = fileURLToPath(new URL(`${crate}/src`, native))
    return readdirSync(src, { recursive: true })
      .filter((file) => file.endsWith('.rs'))
      .map((file) => [join(crate, 'src', file), readFileSync(join(src, file), 'utf8')])
  }
  assert.ok(sources('project').some(([, text]) => text.includes('schema_version')), 'the adapter no longer reads it')
  for (const crate of ['color', 'playback', 'video', 'media', 'd3d', 'engine', 'host']) {
    for (const [file, text] of sources(crate)) assert.ok(!text.includes('schema_version'), file)
  }
})

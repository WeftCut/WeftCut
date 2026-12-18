import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parse } from 'yaml'

import { checkPlan } from './check-plan.mjs'

const workflow = readFileSync(new URL('../../../.github/workflows/electron-ci.yml', import.meta.url), 'utf8')

const step = (plan, name) => plan.find((candidate) => candidate.name === name)

for (const [platform, root] of [
  ['linux', '/repo/apps/desktop'],
  ['darwin', '/repo/apps/desktop'],
  ['win32', 'C:\\repo\\apps\\desktop'],
]) {
  test(`every cargo command on ${platform} is one CI runs`, () => {
    const cargo = checkPlan({ platform, root }).filter((candidate) => candidate.command === 'cargo')
    assert.ok(cargo.length > 0)
    for (const { args } of cargo) {
      const line = `cargo ${args.join(' ')}`
      assert.ok(workflow.includes(line), `electron-ci.yml does not run: ${line}`)
    }
  })
}

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`every Go command on ${platform} is one CI runs, with cgo off as in the build`, () => {
    const go = checkPlan({ platform, root: '/d' }).filter(({ command }) => command === 'go' || command === 'gofmt')
    assert.deepEqual(go.map(({ name }) => name), ['gofmt', 'go vet', 'go test'])
    for (const { command, args, env } of go) {
      const line = `${command} ${args.join(' ')}`
      assert.ok(workflow.includes(line), `electron-ci.yml does not run: ${line}`)
      if (command === 'go') assert.deepEqual(env, { CGO_ENABLED: '0' })
    }
    assert.ok(workflow.includes("CGO_ENABLED: '0'"), 'electron-ci.yml runs the Go gates with cgo on')
  })
}

test('CI lints the tree npm run lint lints, with the same config', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(scripts.lint, 'oxlint src')
  assert.ok(
    workflow.includes('oxlint -c apps/desktop/.oxlintrc.json --format=github apps/desktop/src'),
    'electron-ci.yml does not lint apps/desktop/src with apps/desktop/.oxlintrc.json',
  )
})

// The unit suite holds cases each platform skips (a POSIX permission bit, a
// Windows drive letter); one runner alone leaves the other's unrun.
test('CI runs the unit suite on Windows and on Linux', () => {
  const runners = Object.values(parse(workflow).jobs)
    .filter((job) => job.steps?.some((s) => s.run === 'npm test'))
    .map((job) => job['runs-on'])
  assert.deepEqual(runners.sort(), ['ubuntu-latest', 'windows-latest'])
})

test('gofmt fails on what it lists, since it exits 0 either way', () => {
  assert.equal(step(checkPlan({ platform: 'linux', root: '/d' }), 'gofmt').failOnOutput, true)
})

test('the weftcut binary is rebuilt before the unit suite that runs it', () => {
  for (const skipRust of [false, true]) {
    const names = checkPlan({ platform: 'linux', root: '/d', skipRust }).map(({ name }) => name)
    assert.ok(names.indexOf('build:cli') >= 0 && names.indexOf('build:cli') < names.indexOf('test'))
  }
})

test('the decode tests get the loader path their binary has no RPATH for', () => {
  const linux = step(checkPlan({ platform: 'linux', root: '/d' }), 'rust: decode')
  assert.equal(linux.env.FFMPEG_DIR, '/d/resources/ffmpeg-lgpl/linux')
  assert.equal(linux.env.LD_LIBRARY_PATH, '/d/resources/ffmpeg-lgpl/linux/lib')

  const mac = step(checkPlan({ platform: 'darwin', root: '/d' }), 'rust: decode')
  assert.equal(mac.env.DYLD_FALLBACK_LIBRARY_PATH, '/d/resources/ffmpeg-lgpl/mac/lib')
})

test('the FFmpeg consumers get their build and loader environment', () => {
  for (const name of ['rust: media', 'rust: host']) {
    const linux = step(checkPlan({ platform: 'linux', root: '/d' }), name)
    assert.equal(linux.env.FFMPEG_DIR, '/d/resources/ffmpeg-lgpl/linux')
    assert.equal(linux.env.LD_LIBRARY_PATH, '/d/resources/ffmpeg-lgpl/linux/lib')
  }
})

test('the engine needs no FFmpeg environment and the local plan leaves pixel tests ignored', () => {
  const plan = checkPlan({ platform: 'linux', root: '/d' })
  const engine = step(plan, 'rust: engine')
  assert.equal(engine.env.FFMPEG_DIR, undefined)
  assert.equal(engine.env.LD_LIBRARY_PATH, undefined)
  for (const test of [engine, step(plan, 'rust: host')]) {
    assert.ok(!test.args.includes('--include-ignored'))
  }
})

test('macOS alone runs the decode tests serially', () => {
  const threads = (platform) =>
    step(checkPlan({ platform, root: '/d' }), 'rust: decode').args.includes('--test-threads=1')
  assert.equal(threads('darwin'), true)
  assert.equal(threads('linux'), false)
  assert.equal(threads('win32'), false)
})

test('macOS serializes media and engine tests that use VideoToolbox', () => {
  for (const name of ['rust: media', 'rust: engine', 'rust: host']) {
    assert.ok(step(checkPlan({ platform: 'darwin', root: '/d' }), name).args.includes('--test-threads=1'))
  }
})

test('Windows prints hardware skip diagnostics for media and engine tests', () => {
  for (const name of ['rust: media', 'rust: engine', 'rust: host']) {
    assert.ok(step(checkPlan({ platform: 'win32', root: 'C:\\d' }), name).args.includes('--show-output'))
  }
})

test('Windows keeps its own PATH key and puts both ffmpeg sets on it', () => {
  const plan = checkPlan({
    platform: 'win32',
    root: 'C:\\d',
    env: { Path: 'C:\\Windows', LIBCLANG_PATH: 'D:\\llvm' },
  })
  const { env } = step(plan, 'rust: decode')
  assert.equal(env.Path, 'C:\\d\\resources\\ffmpeg\\win;C:\\d\\resources\\ffmpeg-lgpl\\win\\bin;C:\\Windows')
  assert.equal(env.PATH, undefined)
  assert.equal(env.FFMPEG_DIR, 'C:/d/resources/ffmpeg-lgpl/win')
  assert.equal(env.LIBCLANG_PATH, 'D:\\llvm')
})

test('both addons are rebuilt before anything reads them', () => {
  const names = checkPlan({ platform: 'linux', root: '/d' }).map(({ name }) => name)
  const firstReader = names.indexOf('typecheck')
  assert.ok(names.indexOf('napi:build') >= 0 && names.indexOf('napi:build') < firstReader)
  assert.ok(names.indexOf('napi:build:decode') >= 0 && names.indexOf('napi:build:decode') < firstReader)
})

test('--skip-rust leaves the Go and TypeScript gates and no cargo step', () => {
  const plan = checkPlan({ platform: 'linux', root: '/d', skipRust: true })
  assert.deepEqual(
    plan.map(({ name }) => name),
    ['gofmt', 'go vet', 'go test', 'typecheck', 'lint', 'knip', 'test:scripts', 'mcp:catalog:check', 'build:cli', 'test'],
  )
})

test('an unknown platform is refused', () => {
  assert.throws(() => checkPlan({ platform: 'freebsd', root: '/d' }), /Unsupported platform/)
})

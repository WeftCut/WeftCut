const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const data = process.argv[2] || path.join(__dirname, 'data')
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
const paths = ['snapshot', 'bitmap', 'canvas', 'external', 'owned']
let hash, version
for (const platform of ['darwin', 'win32']) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(data, platform, name + '.json'), 'utf8'))
  const check = (row, route) => {
    assert.equal(row.platform, platform)
    assert.equal(row.route, route)
    hash ??= row.sha256
    version ??= row.electron
    assert.equal(row.sha256, hash)
    assert.equal(row.electron, version)
  }
  console.log(platform)
  const rows = {}
  for (const route of [...paths, 'copy', 'raw', 'read', 'roundtrip']) {
    const rounds = paths.includes(route) ? [1, 2, 3] : [1]
    const samples = rounds.map((i) => {
      const row = read('r' + i + '/time-' + route)
      check(row, route)
      assert.ok(row.counts.every((n) => n > 0) && row.counts.length === 3 && row.raf.n)
      if (route !== 'raw' && route !== 'read') {
        assert.equal(row.fence.n, row.submit.n)
        assert.equal(row.presented, row.submit.n * row.counts.length)
      }
      return row
    })
    const med = (fn) => median(samples.map(fn))
    rows[route] = {
      runs: rounds.length,
      raf99: med((r) => r.raf.p99),
      submit50: med((r) => r.submit?.p50),
      fence50: med((r) => r.fence?.p50),
      fence99: med((r) => r.fence?.p99),
      decodedPerSec: med((r) => +(r.counts.reduce((n, x) => n + x, 0) / r.seconds).toFixed(1)),
      shown: med((r) => r.presented),
      dropped: med((r) => r.dropped + r.overflows),
    }
  }
  console.table(rows)
  const colors = read('color-color')
  check(colors, 'color')
  for (const [tag, { arms }] of Object.entries(colors.results)) {
    for (const arm of Object.values(arms)) {
      const vals = arm.pixels.flatMap((p, i) => p.map((x, c) => Math.abs(x - arms.snapshot.pixels[i][c])))
      assert.equal(Math.max(...vals), arm.maxFromSnapshot)
    }
    console.log(tag, ...paths.map((k) => k + '=' + arms[k].maxFromSnapshot))
  }
  for (const route of ['external', 'owned', 'copy', 'snapshot', 'bitmap', 'roundtrip']) {
    const { counts, imports, sources } = read('traces/trace-' + route + '.events')
    const n = counts.CreateExternalTexture ?? 0
    assert.equal(imports.yes + imports.no, n)
    assert.equal(
      Object.values(sources).reduce((s, x) => s + x, 0),
      n,
    )
    if (['external', 'owned', 'copy'].includes(route)) assert.ok(n > 0)
    console.log(
      route,
      imports.yes + '/' + n,
      'zero-copy imports,',
      counts['RasterImplementation::ReadbackImagePixels'] ?? 0,
      'readbacks',
    )
  }
  if (platform !== 'darwin') continue
  for (const group of ['shared', 'recheck']) {
    if (!fs.existsSync(path.join(data, platform, group))) continue
    console.log(group)
    for (const route of ['external', 'copy', 'bitmap']) {
      const runs = []
      const checkFrames = read(group + '/check-' + route)
      assert.equal(checkFrames.length, 12)
      for (const [i, row] of checkFrames.entries()) {
        assert.equal(row.timestamp, Math.round((i * 1e6) / 30))
        assert.ok(row.pixels > 0 && row.max <= 1)
      }
      const { imports, counts } = read(group + '/trace-' + route + '.events')
      if (route !== 'bitmap') {
        assert.ok(counts.CreateExternalTexture > 0)
        assert.equal(imports.yes + imports.no, counts.CreateExternalTexture)
      }
      for (const rep of [1, 2, 3]) {
        const frames = fs
          .readFileSync(path.join(data, platform, group, 'r' + rep + '-' + route + '.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map(JSON.parse)
        assert.equal(frames.length, 120)
        for (const [i, row] of frames.entries()) {
          assert.equal(row.route, route)
          assert.equal(row.seen.index, i)
          assert.equal(row.seen.timestamp, Math.round((i * 1e6) / 30))
          assert.ok(row.releaseMs >= row.drawMs)
        }
        const warm = frames.slice(6)
        const mean = (fn) => warm.reduce((s, x) => s + fn(x), 0) / warm.length
        runs.push({
          total: mean((r) => r.releaseMs),
          handoff: mean((r) => r.releaseMs - r.drawMs),
          p95: warm.map((r) => r.releaseMs).sort((a, b) => a - b)[Math.ceil(warm.length * 0.95) - 1],
        })
      }
      console.log(
        route,
        imports,
        'max channel delta',
        Math.max(...checkFrames.map((f) => f.max)),
        ...['total', 'handoff', 'p95'].map((k) => k + '=' + median(runs.map((r) => r[k])).toFixed(3)),
      )
    }
  }
}

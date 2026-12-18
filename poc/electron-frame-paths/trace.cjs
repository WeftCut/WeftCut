const fs = require('node:fs')
const path = require('node:path')
const out = process.argv[2] || 'results'
for (const name of fs.readdirSync(out).filter((n) => n.endsWith('.trace.json'))) {
  const { traceEvents: events } = JSON.parse(fs.readFileSync(path.join(out, name), 'utf8'))
  const start = events.find((e) => e.name === 'frames-start')?.ts
  const end = events.find((e) => e.name === 'frames-end')?.ts
  if (!(end > start)) throw Error('Missing trace markers: ' + name)
  const counts = {}
  const imports = { yes: 0, no: 0, unknown: 0 }
  const sources = {}
  for (const event of events) {
    if (event.ts < start || event.ts >= end || event.ph === 'E' || event.ph === 'e') continue
    const key = event.name
    if (key === 'CreateExternalTexture') {
      const v = event.args?.zero_copy
      imports[v === true ? 'yes' : v === false ? 'no' : 'unknown']++
      const source = event.args?.video_frame?.replace(/timestamp:-?\d+ /g, '')
      if (source) sources[source] = (sources[source] || 0) + 1
    }
    if (
      /^[\w:. -]{1,130}$/.test(key) &&
      /texture|readback|sharedimage|videoframe|copy|videotoolbox|d3d11|videodecoder|imagebitmap/i.test(key)
    )
      counts[key] = (counts[key] || 0) + 1
  }
  const result = { windowMs: (end - start) / 1000, imports, sources, counts }
  fs.writeFileSync(
    path.join(out, name.replace('.trace.json', '.events.json')),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log(name, imports)
}

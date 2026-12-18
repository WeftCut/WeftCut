const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { join } = require('node:path')
const root = process.env.INPUT || '.'
const name = (tag) => join(root, 'test_1080p_color_' + tag + '.mp4')
const ff = (...args) =>
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], { encoding: 'utf8' })
const hash = (file) => ff('-i', file, '-frames:v', '1', '-f', 'hash', '-').trim()
const entries = [
  ['601ltd', '601p709', 1, 6],
  ['601ltd', '601p709srgb', 1, 13],
  ['601ltd', '601psrgb', 6, 13],
  ['709ltd', '709psrgb', 1, 13],
]
for (const [src, tag, primaries, transfer] of entries) {
  const target = name(tag)
  if (fs.existsSync(target)) throw Error('Use a clean fixture directory: ' + tag)
  ff(
    '-i',
    name(src),
    '-c:v',
    'copy',
    '-bsf:v',
    'h264_metadata=colour_primaries=' + primaries + ':transfer_characteristics=' + transfer,
    '-color_primaries',
    String(primaries),
    '-color_trc',
    String(transfer),
    target,
  )
  const pixels = hash(target)
  if (hash(name(src)) !== pixels) throw Error('Decoded samples changed: ' + tag)
  console.log(tag, pixels)
}

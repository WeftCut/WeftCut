import type { PNG } from 'pngjs'

type Band = { rgb: number[], lower: number[], upper: number[] }
export type HdrRamp = { grey: Band[], colour: Band[] }

const chromaSample = 2

export function compareHdrRamp(ramp: HdrRamp, actual: PNG, browser: PNG | null) {
  const operatorDelta = [0, 0, 0]
  const browserDelta = browser && [0, 0, 0]
  const outside = new Map<string, object>()
  const compared = new Set<string>()
  for (let i = 0; i < actual.data.length; i += 4) {
    const x = i / 4 % actual.width
    const y = Math.floor(i / 4 / actual.width)
    const row = y < actual.height / 2 ? 'grey' : 'colour'
    const bands = ramp[row]
    const index = Math.floor(x * bands.length / actual.width)
    const { rgb, lower, upper } = bands[index]
    // Chromium interpolates 4:2:0 chroma and the engine takes the nearest
    // sample, so the two differ where a patch meets its neighbour. One chroma
    // sample spans two pixels: the browser comparison starts that far inside.
    const width = actual.width / bands.length
    const height = actual.height / 2
    const edge = Math.min(x % width, width - 1 - x % width, y % height, height - 1 - y % height)
    const inside = edge >= chromaSample
    if (actual.data[i + 3] !== 255 || (browser && browser.data[i + 3] !== 255)) throw Error('expected opaque ramp')
    for (let c = 0; c < 3; c++) {
      const value = actual.data[i + c]
      operatorDelta[c] = Math.max(operatorDelta[c], Math.abs(value - rgb[c]))
      if (browser && browserDelta && inside) {
        compared.add(row + ' ' + index)
        const canvas = browser.data[i + c]
        browserDelta[c] = Math.max(browserDelta[c], Math.abs(value - canvas))
        // The worker pins the eight input corners. Allow one output code
        // for arithmetic and keep a failing triple from each affected band.
        if (canvas < lower[c] - 1 || canvas > upper[c] + 1) {
          outside.set(row + ' ' + index, { x, y, lower, upper, canvas: [...browser.data.subarray(i, i + 3)] })
        }
      }
    }
  }
  return { operatorDelta, browserDelta, outside, compared: compared.size }
}

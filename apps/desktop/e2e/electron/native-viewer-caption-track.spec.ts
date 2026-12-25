import { expect, test, type Page } from '@playwright/test'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { viewer } from '../../src/main/playback/desktop/policy'
import { viewerIpc, type TextAnswer } from '../../src/shared/nativeViewer'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { interiorTolerance, textCanvasSwitches, waitForProject } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const canvas = { width: 960, height: 360, fpsNum: 30, fpsDen: 1 }
const count = 200
const duration = 200_000
const late = (count - 1) * duration
const samples = [0, count / 2 * duration, late]

async function author(page: Page, parentFolder: string) {
  await newProject(page, { parentFolder, name: 'Headings', canvas })
  const ground = await invokeCmd<string>(page, 'add_track')
  await invokeCmd(page, 'add_color_layer', { trackId: ground, tStartUs: 0, durationUs: late + 2_000_000,
    width: canvas.width, height: canvas.height, color: { r: 4, g: 8, b: 16, a: 255 } })
  const trackId = await invokeCmd<string>(page, 'add_track')
  const line = 'M'.repeat(16)
  for (let i = 0; i < count; i++) {
    const content = [line, 'Channel ' + i, line, line].join('\n')
    const layerId = await invokeCmd<string>(page, 'add_text_layer', { trackId, content, tStartUs: i * duration,
      durationUs: i === count - 1 ? 2_000_000 : duration })
    // Top-left alignment in an even, centred box keeps the corner integral even for odd raster dimensions.
    await invokeCmd(page, 'update_layer_params', { layerId, patch: {
      kind: 'Text', font_size_px: 56, box_w: 900, box_h: 300, align: 'Left', valign: 'Top',
    } })
  }
  await invokeCmd(page, 'project_save')
  return page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
}

async function frame(page: Page, time: number, engine: boolean) {
  await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), time)
  await page.waitForFunction(({ time, engine }) => {
    const api = window.__weftcutTest!
    if (api.previewResourceProbe()?.positionUs !== time) return false
    if (!engine) return true
    const s = api.nativeVideoScreen!()
    return s?.owner === 'engine' && !s.tick?.playing && s.tick?.outcome === 'exact'
      && s.picture && s.picture.id === s.submitted?.id && Number(s.picture.positionUs) === time
  }, { time, engine }, { timeout })
  const result = await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())
  expect(result.positionUs).toBe(time)
  const png = PNG.sync.read(Buffer.from(result.pngBase64, 'base64'))
  expect([png.width, png.height]).toEqual([canvas.width, canvas.height])
  expect(png.data.some((v, i) => i % 4 === 0 && v > 128)).toBe(true)
  return png.data
}

type Measurements = { titles: Map<string, number> }

test('titles larger in total than twice the store play on the engine and seek back to the first @serial', async () => {
  test.setTimeout(10 * timeout)
  const parentFolder = tmpDir('viewer-headings-')
  const reference = await launchApp({ chromiumSwitches: textCanvasSwitches, env: { WEFTCUT_NATIVE_VIDEO: '' } })
  const frames = new Map<number, Buffer>()
  let projectId: string
  try {
    projectId = await author(reference.page, parentFolder)
    for (const time of samples) {
      const pixels = await frame(reference.page, time, false)
      for (const previous of frames.values()) expect(pixels.equals(previous)).toBe(false)
      frames.set(time, pixels)
    }
    await invokeCmd(reference.page, 'project_close')
  } finally { await reference.app.close() }

  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await newProject(page, { parentFolder, name: 'Empty', canvas })
    await app.evaluate(({ app, BrowserWindow }, channel) => {
      const target = app as unknown as Measurements
      target.titles = new Map()
      for (const w of BrowserWindow.getAllWindows()) w.webContents.ipc.on(channel, (_, answer: TextAnswer) => {
        if (answer.kind === 'description' && answer.picture) {
          const { key, width, height } = answer.picture
          target.titles.set(key, width * height * 4)
        }
      })
    }, viewerIpc.text)
    await invokeCmd(page, 'project_open', { path: join(parentFolder, 'Headings') })
    await waitForProject(page, projectId, timeout)
    const screen = () => page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!)
    async function compare(time: number) {
      const actual = await frame(page, time, true)
      const expected = frames.get(time)!
      let error = 0
      for (let i = 0; i < actual.length; i++) error = Math.max(error, Math.abs(actual[i] - expected[i]))
      expect(error, 'RGBA at ' + time).toBeLessThanOrEqual(interiorTolerance)
    }
    await compare(0)
    const first = await screen()
    const bytes = await app.evaluate(({ app }) =>
      [...(app as unknown as Measurements).titles.values()].reduce((sum, size) => sum + size, 0))
    expect(BigInt(bytes)).toBeGreaterThan(2n * viewer.storeBytes)
    await page.evaluate(() => window.__weftcutTest!.transportPlay())
    await page.waitForFunction(time => {
      const s = window.__weftcutTest!.nativeVideoScreen!()
      return s?.owner === 'engine' && s.tick?.playing && Number(s.picture?.positionUs) >= time
    }, late, { timeout })
    await page.evaluate(() => window.__weftcutTest!.transportPause())
    for (const time of [late, samples[1], 0]) {
      await compare(time)
      const current = await screen()
      expect(current.owner).toBe('engine')
      expect(current.picture!.view).toBe(first.picture!.view)
      expect(current.giveBacks).toEqual(first.giveBacks)
      expect(current.ownerCompositeCount).toBe(first.ownerCompositeCount)
      expect(current.yields).toBe(first.yields)
    }
  } finally { await app.close() }
})

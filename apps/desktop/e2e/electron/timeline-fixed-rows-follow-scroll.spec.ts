import { expect, test, type Page } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { launchApp, newProject, tmpDir } from './helpers/driver'

/**
 * The ruler and the playhead are outside the track viewport and follow its
 * horizontal scroll through a CSS scroll timeline, which maps the viewport's
 * scroll range onto `--timeline-max-scroll-x` (`useScrollTimelineRange`). If
 * that distance ever differs from the range Chromium scrolls, the fixed rows
 * drift against the lanes, by more the further the view is scrolled. Only a
 * laid-out page can show it: jsdom neither lays out nor runs scroll timelines.
 *
 * Chromium snaps the range to device pixels, so the sweep also runs at a forced
 * fractional scale, where whole CSS pixels and device pixels part.
 */

/// One clip from 0, so its left edge is where time 0 sits on the lane and its
/// width gives the scale.
const CLIP_S = 600
/// Float noise only. A range off by a device pixel puts the rows up to that
/// far off the lanes at the far end, which this catches at any scale.
const TOLERANCE_PX = 0.1

interface Reading {
  scrollLeft: number
  /// How far a ruler tick sits from the same time on the lane.
  rulerOffPx: number
  /// The same for the playhead, which lives in the time-mark layer.
  playheadOffPx: number
}

/** Scroll the track viewport to `scrollLeft` (clamped by the page, so a huge
 *  value is the far end) and measure once the frame has painted. */
async function readAt(page: Page, scrollLeft: number): Promise<Reading> {
  return page.evaluate(async ({ scrollLeft, clipS }) => {
    const viewport = document.querySelector<HTMLElement>('[data-testid="timeline-track-viewport"]')!
    viewport.scrollLeft = scrollLeft
    await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    const clip = viewport.querySelector<HTMLElement>('[data-layer-id]')!.getBoundingClientRect()
    const pxPerSec = clip.width / clipS
    // A tick's `left` is its time in content px, so the same time on the lane
    // is that far from the clip's left edge. Read as a typed value: `style.left`
    // serialises to six significant digits, a whole pixel past 100 000 px.
    const tick = document.querySelector<HTMLElement>('[data-testid="timeline-ruler"] [style*="left"]')!
    const tickLeftPx = (tick.attributeStyleMap.get('left') as CSSUnitValue).value
    const rulerOffPx = tick.getBoundingClientRect().left - (clip.left + tickLeftPx)
    const playhead = document.querySelector<HTMLElement>('[data-testid="timeline-playhead"]')!
    const playheadS = (window as unknown as { __playheadS: number }).__playheadS
    const playheadOffPx = playhead.getBoundingClientRect().left - (clip.left + playheadS * pxPerSec)
    return { scrollLeft: viewport.scrollLeft, rulerOffPx, playheadOffPx }
  }, { scrollLeft, clipS: CLIP_S })
}

for (const { label, appArgs, dpr } of [
  { label: 'at the display\'s scale', appArgs: [], dpr: null },
  { label: 'at a forced 1.25x scale', appArgs: ['--force-device-scale-factor=1.25'], dpr: 1.25 },
]) test(`the ruler and the playhead stay on the lanes' time axis at every scroll offset, after a zoom too, ${label}`, async () => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp({ appArgs })
  let client: Client | null = null
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-fixed-rows-'), name: 'fixed-rows', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.locator('.splash-screen')).toHaveCount(0, { timeout: 15_000 })
    if (dpr !== null) expect(await page.evaluate(() => devicePixelRatio), 'the forced scale took effect').toBe(dpr)

    const info = await page.evaluate(() => (window as any).api.mcp.getInfo()) as { url: string; bearer_token: string }
    client = new Client({ name: 'Fixed rows spec', version: '1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }))
    const tracks = await client.readResource({ uri: 'project://tracks' })
    const trackId = JSON.parse((tracks.contents[0] as { text: string }).text)[0].track_id as string
    const added = await client.callTool({ name: 'add_layers', arguments: { layers: [{ track_id: trackId, t_start_us: 0, t_end_us: CLIP_S * 1_000_000, content: { kind: 'color', color: { r: 28, g: 76, b: 128, a: 255 } } }] } })
    expect(added.isError).not.toBe(true)
    const viewport = page.locator('[data-testid="timeline-track-viewport"]')
    await expect(viewport.locator('[data-layer-id]')).toHaveCount(1)

    // The playhead is the time-mark layer's one mark here; park it mid-film
    // with a click on the ruler and read back the time it took.
    const ruler = await page.locator('[data-testid="timeline-ruler"]').boundingBox()
    const view = await viewport.boundingBox()
    if (!ruler || !view) throw new Error('timeline has no layout box')
    await page.mouse.click(view.x + view.width * 0.6, ruler.y + ruler.height / 2)
    const parkPlayhead = () => page.evaluate((clipS) => {
      const viewport = document.querySelector<HTMLElement>('[data-testid="timeline-track-viewport"]')!
      const clip = viewport.querySelector<HTMLElement>('[data-layer-id]')!.getBoundingClientRect()
      const playhead = document.querySelector<HTMLElement>('[data-testid="timeline-playhead"]')!.getBoundingClientRect()
      const s = (playhead.left - clip.left) / (clip.width / clipS)
      ;(window as unknown as { __playheadS: number }).__playheadS = s
      return s
    }, CLIP_S)
    // Read at rest, with nothing scrolled: this is the time the later readings
    // hold the playhead to.
    await viewport.evaluate(el => { el.scrollLeft = 0 })
    expect(await parkPlayhead()).toBeGreaterThan(0)

    const sweep = async () => {
      const far = (await readAt(page, 1e9)).scrollLeft
      expect(far).toBeGreaterThan(view.width)
      for (const offset of [0, 137.5, far / 3, far / 2, far - 1, far]) {
        const got = await readAt(page, offset)
        expect.soft(Math.abs(got.rulerOffPx), `ruler at scrollLeft ${got.scrollLeft}`).toBeLessThanOrEqual(TOLERANCE_PX)
        expect.soft(Math.abs(got.playheadOffPx), `playhead at scrollLeft ${got.scrollLeft}`).toBeLessThanOrEqual(TOLERANCE_PX)
      }
      return far
    }
    const farBefore = await sweep()

    // Zoom in: the content gets wider, and the range the scroll timeline maps
    // onto has to follow it.
    await page.mouse.move(view.x + view.width * 0.5, view.y + view.height * 0.5)
    await page.keyboard.down('Control')
    for (let notch = 0; notch < 4; notch++) await page.mouse.wheel(0, -100)
    await page.keyboard.up('Control')
    await expect.poll(async () => (await readAt(page, 1e9)).scrollLeft).toBeGreaterThan(farBefore * 1.5)
    await sweep()
  } finally {
    await client?.close().catch(() => {})
    await app.close()
  }
})

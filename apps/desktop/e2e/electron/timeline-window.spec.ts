import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Project } from '../../src/main/state/model'
import { HOLD_EXTRAPOLATION, inIdentity, outIdentity } from '../../src/shared/keyframe'
import { invokeCmd, launchApp, newProject, summary, tmpDir } from './helpers/driver'

test('clips, transition chips and expanded keys follow the viewport at fixed density', async () => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  try {
    const parent = tmpDir('weftcut-window-')
    await newProject(page, { parentFolder: parent, name: 'seed',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 1_000_000 })
    await invokeCmd(page, 'project_save')
    const fixture: Project = JSON.parse(fs.readFileSync(path.join(parent, 'seed', 'project.wcpr'), 'utf8'))
    const root = fixture.compositions[fixture.root_id]!
    const seed = root.tracks.find(t => t.layers.length)!.layers.pop()!
    const track = root.tracks.find(t => t.role === 'ARoll')!
    const viewport = page.getByTestId('timeline-track-viewport')
    const counts = () => viewport.evaluate(el => ({
      clips: el.querySelectorAll('.timeline-layer[data-layer-id]').length,
      transitions: el.querySelectorAll('[data-transition-id]').length,
      keys: el.querySelectorAll('.kf-sublane-diamond').length,
    }))
    const heads = []
    for (const length of [64, 256]) {
      const keyIds = Array.from({ length }, () => randomUUID())
      track.layers = keyIds.map((id, i) => ({
        ...seed, id: randomUUID(), t_start_us: i * 1_000_000,
        t_end_us: (i + 1) * 1_000_000 + (i % 2 === 0 ? 200_000 : 0),
        params: { kind: 'Color', width: root.width, height: root.height, color: {
          mode: 'Keyframed', extrapolate: HOLD_EXTRAPOLATION, value: [{
            id, t_us: 0, value: { r: 0, g: 80, b: 140, a: 255 },
            in: inIdentity(), out: outIdentity(), continuity: 'Broken', segment: { kind: 'Linear' },
          }],
        } },
      }))
      root.transitions = Array.from({ length: length / 2 }, (_, i) => ({
        id: randomUUID(), from_layer: track.layers[2 * i]!.id, to_layer: track.layers[2 * i + 1]!.id,
        duration_us: 200_000, extended_us: 0, kind: { kind: 'Crossfade' },
      }))
      root.duration_us = length * 1_000_000
      const dir = path.join(parent, String(length))
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'project.wcpr'), JSON.stringify(fixture))
      await invokeCmd(page, 'project_open', { path: dir })
      const clip = (i: number) => viewport.locator(`.timeline-layer[data-layer-id="${track.layers[i]!.id}"]`)
      const chip = (i: number) => viewport.locator(`[data-transition-id="${root.transitions[i / 2]!.id}"]`)
      const key = (i: number) => viewport.locator(`.kf-sublane-diamond[data-kf-id="${keyIds[i]}"]`)
      await expect(clip(0)).toBeAttached()
      const row = viewport.locator(`[data-testid="timeline-track-row"][data-track-id="${track.id}"]`)
      if (!await row.getByTestId('kf-sublane').count()) await row.getByTestId('kf-lane-twirl').click()
      const pitch = await clip(1).evaluate(el => parseFloat(el.style.left))
      expect(pitch).toBeGreaterThan(0)
      const checkPair = async (i: number) => {
        await expect(clip(i)).toBeAttached()
        await expect(clip(i + 1)).toBeAttached()
        await expect(chip(i)).toBeAttached()
        await expect(key(i)).toBeAttached()
      }
      await checkPair(0)
      heads.push(await counts())
      const enabledOpacity = await clip(0).evaluate(el => getComputedStyle(el).opacity)
      const middle = length / 2
      await viewport.evaluate((el, x) => { el.scrollLeft = x }, middle * pitch)
      await checkPair(middle)
      await expect(clip(0)).not.toBeAttached()
      await expect(chip(0)).not.toBeAttached()
      await expect(key(0)).not.toBeAttached()
      await invokeCmd(page, 'set_layers_enabled', { layerIds: [track.layers[0]!.id], enabled: false })
      await expect(clip(0)).not.toBeAttached()
      await viewport.evaluate((el, x) => { el.scrollLeft = x }, (length - 2) * pitch)
      await checkPair(length - 2)
      await expect(clip(middle)).not.toBeAttached()
      await viewport.evaluate(el => { el.scrollLeft = 0 })
      await checkPair(0)
      await expect(clip(length - 2)).not.toBeAttached()
      await expect(clip(0)).not.toHaveCSS('opacity', enabledOpacity)
      const disabledOpacity = await clip(0).evaluate(el => getComputedStyle(el).opacity)
      await invokeCmd(page, 'project_undo')
      await expect(clip(0)).toHaveCSS('opacity', enabledOpacity)
      await invokeCmd(page, 'project_redo')
      await expect(clip(0)).toHaveCSS('opacity', disabledOpacity)
      expect(await counts()).toEqual(heads.at(-1))
    }
    expect(heads[1]).toEqual(heads[0])
  } finally {
    await app.close()
  }
})

test('a linked video and audio pair repaints after leaving the window', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-window-media-'), name: 'media',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const mediaDir = process.env.WEFTCUT_TEST_MEDIA || fileURLToPath(new URL('../fixtures/media/', import.meta.url))
    const mediaId = await invokeCmd<string>(page, 'import_media', { path: path.join(mediaDir, 'test_audio_timing_zero_pts.mkv') })
    const trackId = (await summary(page)).tracks.find(t => t.role === 'a-roll')!.id
    await invokeCmd(page, 'add_media_layer', { trackId, mediaId, tStartUs: 0 })
    await invokeCmd(page, 'add_color_layer', { tStartUs: 60_000_000, durationUs: 1_000_000 })
    const viewport = page.getByTestId('timeline-track-viewport')
    const strips = ['timeline-filmstrip', 'timeline-waveform']
    const expectPreviews = async () => {
      for (const id of strips) {
        const strip = viewport.getByTestId(id)
        await expect(strip).toHaveAttribute('data-state', 'ready', { timeout: 30_000 })
        await expect.poll(() => strip.locator('canvas').evaluateAll(canvases => canvases.some(canvas => {
          if (!(canvas instanceof HTMLCanvasElement)) return false
          const { width, height } = canvas
          if (!width || !height) return false
          const pixels = canvas.getContext('2d')!.getImageData(0, 0, width, height).data
          return pixels.some((alpha, i) => i % 4 === 3 && alpha !== 0)
        })), { message: id }).toBe(true)
      }
    }
    await expectPreviews()
    await viewport.evaluate(el => { el.scrollLeft = el.scrollWidth })
    for (const id of strips) await expect(viewport.getByTestId(id)).toHaveCount(0)
    await viewport.evaluate(el => { el.scrollLeft = 0 })
    await expectPreviews()
  } finally {
    await app.close()
  }
})

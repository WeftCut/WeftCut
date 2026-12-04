import { expect, test } from '@playwright/test'
import { invokeCmd, launchApp, newProject, rootSummary, tmpDir } from './helpers/driver'

test('link badges stay outside the sticky header column when horizontally scrolled', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-link-header-'), name: 'link-header',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    const { tracks } = await rootSummary<{ tracks: Array<{ id: string; role: string | null }> }>(page)
    const topTrack = tracks.find(track => track.role === 'b-roll')!
    const anchor = await invokeCmd<string>(page, 'add_color_layer', {
      trackId: topTrack.id, tStartUs: 0, durationUs: 10_000_000,
    })
    const hidden = await invokeCmd<string>(page, 'add_color_layer', {
      tStartUs: 0, durationUs: 10_000_000,
    })
    await invokeCmd(page, 'links_create', { layerIds: [anchor, hidden] })
    const badge = page.getByTestId('link-hidden-badge')
    await expect(badge).toHaveText('+1')
    const viewport = page.getByTestId('timeline-track-viewport')
    await viewport.evaluate(el => { el.scrollLeft = 80 })
    await expect.poll(() => viewport.evaluate(el => el.scrollLeft)).toBe(80)
    // The badge's box moves behind the header, but its paint and pointer
    // target must be covered even in the reserved space above the first row.
    const covered = await badge.evaluate(el => {
      const box = el.getBoundingClientRect()
      const header = document.querySelector('[data-testid="track-header"]')!.getBoundingClientRect()
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      return {
        insideHeaderColumn: x > header.left && x < header.right,
        badgeHit: !!document.elementFromPoint(x, y)?.closest('[data-testid="link-tab-anchor"]'),
      }
    })
    await page.getByTestId('timeline-layout').screenshot({ path: test.info().outputPath('link-header.png') })
    expect(covered).toEqual({ insideHeaderColumn: true, badgeHit: false })

    // Preserve the upward tab and its reveal action in the time area.
    await viewport.evaluate(el => { el.scrollLeft = 0 })
    const box = (await badge.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(page.locator(`.timeline-layer[data-layer-id="${hidden}"]`)).toBeVisible()
    await expect(badge).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('playhead stays continuous from the ruler through fixed rows to the tracks', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-playhead-layout-'), name: 'playhead-layout',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 10_000_000 })
    await page.locator('button[data-quick-action="toggleDisplayMode"]').click()
    for (let i = 0; i < 3; i++) {
      await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 10_000_000 })
    }
    const ruler = (await page.getByTestId('timeline-ruler').boundingBox())!
    await page.mouse.click(ruler.x + 100, ruler.y + 10)

    // One painted line means gradients, glow and frame shading cannot restart
    // at row boundaries. Check its real geometry rather than individual rows.
    await expect(page.locator('[data-testid$="playhead"]')).toHaveCount(1)
    const continuity = () => page.getByTestId('timeline-layout').evaluate(layout => {
      const line = layout.querySelector('[data-testid="timeline-playhead"]')!.getBoundingClientRect()
      const ruler = layout.querySelector('[data-testid="timeline-ruler"]')!.getBoundingClientRect()
      const viewport = layout.querySelector('[data-testid="timeline-track-viewport"]')!.getBoundingClientRect()
      return Math.max(Math.abs(line.top - ruler.top), Math.abs(line.bottom - viewport.bottom))
    })
    const expectContinuous = async () => {
      await expect.poll(continuity).toBeLessThan(0.1)
    }
    await expectContinuous()
    await page.locator('button[data-quick-action="toggleMarkersVisible"]').click()
    await expect(page.getByTestId('timeline-marker-lane')).toHaveCount(0)
    await expectContinuous()
    await page.locator('button[data-quick-action="toggleMarkersVisible"]').click()
    await expect(page.getByTestId('timeline-marker-lane')).toBeVisible()
    await expectContinuous()

    // Position follows the time axis while vertical track scrolling leaves it fixed.
    await page.mouse.click(ruler.x + 200, ruler.y + 10)
    await expect.poll(async () => (await page.getByTestId('timeline-playhead').boundingBox())!.x).toBeGreaterThan(ruler.x + 150)
    await expectContinuous()
    const headX = (await page.getByTestId('timeline-playhead').boundingBox())!.x
    const scroll = await page.getByTestId('timeline-track-viewport').evaluate(el => {
      el.scrollLeft = 80; el.scrollTop = 30
      return { left: el.scrollLeft, top: el.scrollTop }
    })
    expect(scroll.left).toBeGreaterThan(0)
    expect(scroll.top).toBeGreaterThan(0)
    await expect.poll(async () => (await page.getByTestId('timeline-playhead').boundingBox())!.x).toBeCloseTo(headX - scroll.left, 0)
    await expectContinuous()
    await page.getByTestId('timeline-layout').screenshot({ path: test.info().outputPath('playhead-continuity.png') })
  } finally {
    await app.close()
  }
})

test('the height handle continues under the header column and never starts a rename', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-header-height-'), name: 'header-height',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    const lane = page.getByTestId('track-lane').first()
    const header = page.getByTestId('track-header').first()
    const name = page.getByTestId('track-header-name').first()
    const rename = page.getByRole('textbox', { name: /^Rename / })
    // Once in the default A/B Roll display, once with every track shown.
    for (const mode of ['A/B Roll', 'all tracks']) {
      if (mode === 'all tracks') await page.locator('button[data-quick-action="toggleDisplayMode"]').click()
      await expect(lane).toBeVisible()
      const laneBox = (await lane.boundingBox())!
      const headerBox = (await header.boundingBox())!
      // One line across the row: the header part sits at the lane part's y.
      const inLane = (await page.getByTestId('track-height-handle').first().boundingBox())!
      const inHeader = (await page.getByTestId('track-header-height-handle').first().boundingBox())!
      expect(inHeader.y, mode).toBeCloseTo(inLane.y, 1)
      expect(inHeader.height, mode).toBeCloseTo(inLane.height, 1)
      expect(inHeader.x, mode).toBeCloseTo(headerBox.x, 1)
      // The column is the header plus its 1px divider; the handle spans both.
      expect(Math.abs(inHeader.width - headerBox.width), mode).toBeLessThanOrEqual(1)
      expect(inHeader.x + inHeader.width, mode).toBeCloseTo(inLane.x, 1)

      // Under the track's name, on the row's bottom line: the handle owns it,
      // and it is no part of the header, so the name's double-click cannot fire.
      const nameBox = (await name.boundingBox())!
      const x = nameBox.x + nameBox.width / 2
      const y = inHeader.y + inHeader.height / 2
      const handleAt = (atY: number) => page.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x!, y!)
        return {
          id: el?.getAttribute('data-testid'),
          cursor: el && getComputedStyle(el).cursor,
          inHeader: !!el?.closest('[data-testid="track-header"]'),
        }
      }, [x, atY])
      const owner = { id: 'track-header-height-handle', cursor: 'ns-resize', inHeader: false }
      expect(await handleAt(y), mode).toEqual(owner)

      // One line, one highlight: hovering either part lights the other too.
      const parts = [page.getByTestId('track-height-handle').first(), page.getByTestId('track-header-height-handle').first()]
      const fills = () => Promise.all(parts.map((p) => p.evaluate((el) => getComputedStyle(el).backgroundColor)))
      const [idle] = await fills()
      for (const [px, part] of [[inLane.x + 40, 'lane'], [x, 'header']] as const) {
        await page.mouse.move(px, y)
        await expect.poll(async () => {
          const [inLanePart, inHeaderPart] = await fills()
          return inLanePart !== idle && inLanePart === inHeaderPart
        }, { message: `${mode}: hover on the ${part} part` }).toBe(true)
      }

      // Dragging it resizes the row, the header with the lane.
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x, y + 18)
      await expect.poll(async () => (await lane.boundingBox())!.height, { message: mode }).toBeCloseTo(laneBox.height + 18, 0)
      await page.mouse.up()
      await expect.poll(async () => (await header.boundingBox())!.height, { message: mode }).toBeCloseTo(headerBox.height + 18, 0)

      // A double-click on the handle, where it now is, is not a double-click
      // on the name…
      expect(await handleAt(y + 18), mode).toEqual(owner)
      await page.mouse.dblclick(x, y + 18)
      await expect(rename, mode).toHaveCount(0)
      // …which still starts the rename, so the check above can fail.
      await name.dblclick()
      await expect(rename, mode).toHaveCount(1)
      await page.keyboard.press('Escape')
      await expect(rename, mode).toHaveCount(0)
    }
  } finally {
    await app.close()
  }
})

test('track resize handles cannot cover the ruler after vertical scrolling', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-timeline-layout-'), name: 'layout',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    await page.locator('button[data-quick-action="toggleDisplayMode"]').click()
    for (let i = 0; i < 12; i++) {
      await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 10_000_000 })
    }
    await expect.poll(() => page.getByTestId('track-lane').count()).toBeGreaterThanOrEqual(12)
    const hit = await page.evaluate(async () => {
      const ruler = document.querySelector<HTMLElement>('[data-testid="timeline-ruler"]')!
      const lane = document.querySelector<HTMLElement>('[data-testid="track-lane"]')!
      let viewport = lane.parentElement!
      while (getComputedStyle(viewport).overflowY !== 'auto') viewport = viewport.parentElement!
      const rulerRect = ruler.getBoundingClientRect()
      // Put the first row's splitter exactly over the ruler in the old layout.
      viewport.scrollTop += lane.getBoundingClientRect().bottom - (rulerRect.top + 10)
      await new Promise(requestAnimationFrame)
      const target = document.elementFromPoint(rulerRect.left + 100, rulerRect.top + 10)
      return { ruler: !!target?.closest('[data-testid="timeline-ruler"]'), cursor: target && getComputedStyle(target).cursor }
    })
    expect(hit).toEqual({ ruler: true, cursor: 'ew-resize' })

    const viewport = page.getByTestId('timeline-track-viewport')
    const chrome = ['timeline-ruler', 'timeline-marker-lane', 'timeline-drop-strip']
    for (const id of chrome) {
      const hitOwnSurface = await page.getByTestId(id).evaluate(async (surface, id) => {
        const viewport = document.querySelector<HTMLElement>('[data-testid="timeline-track-viewport"]')!
        const lane = document.querySelector<HTMLElement>('[data-testid="track-lane"]')!
        const rect = surface.getBoundingClientRect()
        const y = rect.top + rect.height / 2
        viewport.scrollTop += lane.getBoundingClientRect().bottom - y
        await new Promise(requestAnimationFrame)
        return !!document.elementFromPoint(rect.left + 100, y)?.closest(`[data-testid="${id}"]`)
      }, id)
      expect(hitOwnSurface, `${id} must own its hit area`).toBe(true)
    }
    await viewport.evaluate(el => { el.scrollTop = 0 })
    const before = await Promise.all(chrome.map(id => page.getByTestId(id).boundingBox()))
    const lane = page.getByTestId('track-lane').first()
    const laneBefore = (await lane.boundingBox())!
    const handle = (await page.getByTestId('track-height-handle').first().boundingBox())!
    await page.mouse.move(handle.x + 100, handle.y + 2)
    await page.mouse.down()
    await page.mouse.move(handle.x + 100, handle.y + 20)
    await expect.poll(async () => (await lane.boundingBox())!.height).toBeCloseTo(laneBefore.height + 18, 0)
    // Height edits cannot move fixed rows or spread the resize cursor to them.
    expect(await Promise.all(chrome.map(id => page.getByTestId(id).boundingBox()))).toEqual(before)
    for (const id of chrome) {
      expect(await page.getByTestId(id).evaluate(el => getComputedStyle(el).cursor)).not.toBe('ns-resize')
    }
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect.poll(async () => (await lane.boundingBox())!.height).toBe(laneBefore.height)

    // All time surfaces share x while headers stay fixed. The store fan-out
    // settles on the next animation frame without a track-tree render.
    const headerX = (await page.getByTestId('track-header').first().boundingBox())!.x
    await viewport.evaluate(el => { el.scrollLeft = 160; el.scrollTop = 90 })
    await expect.poll(async () => {
      const boxes = await Promise.all(chrome.map(id => page.getByTestId(id).boundingBox()))
      const canvas = (await page.getByTestId('timeline-canvas').boundingBox())!
      return Math.max(...boxes.map(b => Math.abs(b!.x - canvas.x)))
    }).toBeLessThan(0.1)
    expect((await page.getByTestId('track-header').first().boundingBox())!.x).toBe(headerX)
    expect((await Promise.all(chrome.map(id => page.getByTestId(id).boundingBox()))).map(b => b!.y)).toEqual(before.map(b => b!.y))

    // The marker row collapses as a pair without entering the track scroll.
    const top = (await viewport.boundingBox())!.y
    await page.locator('button[data-quick-action="toggleMarkersVisible"]').click()
    await expect(page.getByTestId('timeline-marker-lane')).toHaveCount(0)
    await expect(page.getByTestId('timeline-marker-lane-header')).toHaveCount(0)
    await expect.poll(async () => (await viewport.boundingBox())!.y).toBe(top - before[1]!.height)
    await page.locator('button[data-quick-action="toggleMarkersVisible"]').click()
    await expect(page.getByTestId('timeline-marker-lane')).toBeVisible()
    await viewport.evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0 })
    await page.getByTestId('timeline-layout').screenshot({ path: test.info().outputPath('timeline-layout.png') })
  } finally {
    await app.close()
  }
})

test('a clip never draws over its neighbour, however far the timeline zooms out', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-narrow-clips-'), name: 'narrow-clips',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    const { tracks } = await rootSummary<{ tracks: Array<{ id: string; role: string | null }> }>(page)
    const trackId = tracks.find(track => track.role === 'b-roll')!.id
    // Short clips butted end to end, then one long enough that fitting the
    // project shrinks the short ones below every width tier.
    const durationsUs = [100_000, 200_000, 500_000, 1_000_000, 2_000_000, 100_000, 3_000_000, 300_000_000]
    const ids: string[] = []
    let tUs = 0
    for (const durationUs of durationsUs) {
      ids.push(await invokeCmd<string>(page, 'add_color_layer', { trackId, tStartUs: tUs, durationUs }))
      tUs += durationUs
    }
    await expect(page.locator(`.timeline-layer[data-layer-id="${ids.at(-1)}"]`)).toBeVisible()
    // `-` stops at fit-to-project, where the whole project fills the lane: the
    // last clip's right edge reaching the lane's right edge is the witness that
    // the stop was reached, not a press that had not rendered yet.
    const first = page.locator(`.timeline-layer[data-layer-id="${ids[0]}"]`)
    const widthOfFirst = () => first.evaluate(el => el.getBoundingClientRect().width)
    const initialWidth = await widthOfFirst()
    const projectFitsLane = () => page.evaluate(lastId => {
      const lane = document.querySelector('[data-testid="timeline-track-viewport"]')!
      const laneRight = lane.getBoundingClientRect().left + lane.clientLeft + lane.clientWidth
      const last = document.querySelector(`.timeline-layer[data-layer-id="${lastId}"]`)!
      return last.getBoundingClientRect().right <= laneRight + 1
    }, ids.at(-1)!)
    expect(await projectFitsLane(), 'the default zoom already fits the project').toBe(false)
    // Pressing past the stop parks there, so a press that lands late costs nothing.
    await expect.poll(async () => {
      if (await projectFitsLane()) return true
      await page.keyboard.press('-')
      return false
    }, { timeout: 30_000 }).toBe(true)
    expect(await widthOfFirst(), 'zooming out shrank the clips').toBeLessThan(initialWidth)

    const boxes = await page.evaluate(layerIds => layerIds.map(id => {
      const box = document.querySelector(`.timeline-layer[data-layer-id="${id}"]`)!.getBoundingClientRect()
      return { left: box.left, right: box.right }
    }), ids)
    // A sub-pixel clip draws a one-pixel hairline, so allow that much.
    for (let i = 1; i < boxes.length; i++) {
      expect(boxes[i - 1]!.right, `clip ${i - 1} reaches into clip ${i}`).toBeLessThanOrEqual(boxes[i]!.left + 1)
    }
  } finally {
    await app.close()
  }
})

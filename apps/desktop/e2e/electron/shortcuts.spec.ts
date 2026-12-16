import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

test('keyboard settings allow disjoint contexts only and find every owner of a chord', async ({}, info) => {
  const { app, page } = await launchApp({ locale: 'en-US' })
  try {
    await page.locator('.startup-settings-toggle').click()
    await page.locator('#settings-tab-keyboard').click()
    const panel = page.locator('#settings-panel-keyboard')
    const row = (id: string) => panel.locator(`[data-action="${id}"]`)
    const add = async (id: string, key: string) => {
      await row(id).locator('.keybindings-add').click()
      await expect(row(id).locator('.kbd-capture')).toBeFocused()
      await page.keyboard.press(key)
    }
    for (const id of ['toggleTailSnap', 'togglePreviewSnap']) {
      await add(id, 'F3')
      await expect(row(id).locator('.keybindings-chip-label')).toHaveText('F3')
    }
    for (const id of ['previewZoomOut', 'editCrop', 'createCheckpoint', 'stopScreenRecording']) {
      await add(id, 'F3')
      await expect(row(id).locator('.kbd-capture-conflict')).toBeVisible()
      await page.keyboard.press('Escape')
    }
    await add('createCheckpoint', mod + '+0')
    await expect(row('createCheckpoint').locator('.kbd-capture-conflict')).toContainText('Fit timeline')
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: 'Find by key' }).click()
    await page.keyboard.press('F3')
    await expect(panel.locator('[data-action]')).toHaveCount(2)
    await expect(row('toggleTailSnap')).toBeVisible()
    await expect(row('togglePreviewSnap')).toBeVisible()
    expect(await invokeCmd(page, 'keybindings_get')).toEqual({ toggleTailSnap: ['F3'], togglePreviewSnap: ['F3'] })
    await page.screenshot({ path: info.outputPath('owners.png'), animations: 'disabled' })
  } finally { await app.close() }
})

test('bindings survive export, reset, a rejected import and restart', async () => {
  const userDataDir = tmpDir('weftcut-keyboard-profile-')
  const file = path.join(tmpDir('weftcut-keyboard-export-'), 'bindings.json')
  const overrides = { openSettings: ['F4'], togglePreviewSnap: ['F3'], toggleTailSnap: ['F3'] }
  const first = await launchApp({ userDataDir })
  try {
    const { page } = first
    await page.waitForSelector('.startup-titlebar')
    for (const [action, keys] of Object.entries(overrides)) {
      await invokeCmd(page, 'keybindings_set', { action, keys })
    }
    await invokeCmd(page, 'keybindings_export', { dest: file })
    const preset = await invokeCmd<Record<string, string[]>>(page, 'keybindings_apply_preset', { id: 'resolve' })
    expect(preset.openSettings).toBeUndefined()
    expect(await invokeCmd(page, 'keybindings_get')).toEqual(preset)
    await invokeCmd(page, 'keybindings_reset_all')
    expect(await invokeCmd(page, 'keybindings_get')).toEqual({})
    expect(await invokeCmd(page, 'keybindings_import', { src: file })).toEqual(overrides)
    fs.writeFileSync(file, JSON.stringify({ overrides: { ...overrides, save: ['F3'] } }))
    await expect(invokeCmd(page, 'keybindings_import', { src: file })).rejects.toThrow(/conflicts/)
    expect(await invokeCmd(page, 'keybindings_get')).toEqual(overrides)
  } finally { await first.app.close() }

  const { app, page } = await launchApp({ userDataDir })
  try {
    await page.waitForSelector('.startup-titlebar')
    expect(await invokeCmd(page, 'keybindings_get')).toEqual(overrides)
    await page.keyboard.press('F4')
    await expect(page.locator('.settings-panel')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-panel')).toBeHidden()
    await page.keyboard.press(mod + '+,')
    await expect(page.locator('.settings-panel')).toBeHidden()
  } finally { await app.close() }
})

test('one key switches to the agent view and back', async () => {
  const { app, page } = await launchApp()
  try {
    await page.waitForSelector('.startup-titlebar')
    // Before the project opens: a window learns of a new binding by a later event.
    await invokeCmd(page, 'keybindings_set', { action: 'toggleAgentMode', keys: ['F6'] })
    await newProject(page, { parentFolder: tmpDir('weftcut-agent-view-key-'), name: 'agent-view', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.getByTestId('timeline-canvas').first()).toBeAttached()
    const agentView = page.locator('.agent-titlebar')
    await page.keyboard.press('F6')
    await expect(agentView).toBeVisible()
    await page.keyboard.press('F6')
    await expect(agentView).toBeHidden()
  } finally { await app.close() }
})

test('timeline and preview zoom answer from any panel, leave page scale alone and respect the settings dialog', async () => {
  const { app, page } = await launchApp()
  try {
    await page.waitForSelector('.startup-titlebar')
    await invokeCmd(page, 'keybindings_set', { action: 'previewZoomIn', keys: ['F4'] })
    await newProject(page, {
      parentFolder: tmpDir('weftcut-shortcuts-'), name: 'Keyboard',
      canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 },
    })
    const canvas = page.getByTestId('timeline-canvas').first()
    await expect(canvas).toBeAttached()
    const width = () => canvas.evaluate(el => el.getBoundingClientRect().width)
    const pageZoom = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('index.html'))!.webContents.getZoomFactor())
    const initialScale = await pageZoom()
    await page.keyboard.press(mod + '+0')
    await expect.poll(width).toBeGreaterThan(0)
    const fit = await width()
    await page.keyboard.press(mod + '+=')
    await expect.poll(width).toBeGreaterThan(fit)
    const enlarged = await width()
    await page.keyboard.press(mod + '+,')
    await expect(page.locator('.settings-panel')).toBeVisible()
    await page.keyboard.press('=')
    // A modal still owns the keyboard when its focused control loses focus.
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.keyboard.press('=')
    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-panel')).toBeHidden()
    expect(await width()).toBe(enlarged)
    await page.keyboard.press(mod + '+0')
    await expect.poll(width).toBe(fit)

    // The two views have keys of their own, so each is reachable whichever has focus.
    await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 2_000_000 })
    const readout = page.locator('.preview-zoom-select')
    await expect(readout).toBeVisible()
    const fitted = (await readout.textContent())!
    await page.locator('[data-focus-region="preview"]').focus()
    const before = await width()
    await page.keyboard.press(mod + '+=')
    await expect.poll(width).toBeGreaterThan(before)
    await expect(readout).toHaveText(fitted)
    await page.locator('[data-focus-region="timeline"]').first().focus()
    await page.keyboard.press('F4')
    await expect(readout).not.toHaveText(fitted)
    await page.keyboard.press('Z')
    await expect(readout).toHaveText(fitted)
    expect(await pageZoom()).toBe(initialScale)
  } finally { await app.close() }
})

test('the focused performance monitor runs the film and nothing else in the editor', async () => {
  const { app, page } = await launchApp({ locale: 'en-US' })
  try {
    await page.waitForSelector('.startup-titlebar')
    // Before the project opens: a window learns of a new binding by a later event.
    await invokeCmd(page, 'keybindings_set', { action: 'openSettings', keys: ['F4'] })
    await invokeCmd(page, 'keybindings_set', { action: 'seekEnd', keys: ['F6'] })
    await newProject(page, {
      parentFolder: tmpDir('weftcut-monitor-'), name: 'Monitor',
      canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 },
    })
    await expect(page.getByTestId('timeline-canvas').first()).toBeAttached()
    const opened = app.waitForEvent('window')
    await page.evaluate(async () => {
      const win = window.api.win
      await win.create('perf-hud', {
        url: '/?perfHud=1', title: 'Performance', width: 640, height: 560, decorations: false,
      })
      await win.act('perf-hud', 'show')
      await win.act('perf-hud', 'focus')
    })
    const monitor = await opened
    await expect(monitor.locator('.perf-hud-window')).toBeVisible()
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getFocusedWindow()?.webContents.getURL().includes('perfHud=1'))).toBe(true)
    await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 2_000_000 })
    const playheadUs = () => page.evaluate(() => (window as any).__weftcutTest.getPlayheadUs())
    await page.evaluate(() => {
      const ran: string[] = []
      Object.assign(window, { __ranFromMonitor: ran })
      window.api.on('shortcuts:run', (payload) => ran.push((payload as { id: string }).id))
    })
    await monitor.keyboard.press('F4')
    await monitor.keyboard.press(mod + '+W')
    await monitor.keyboard.press(mod + '+Z')
    // Pressed last: once it has moved the playhead, the three before it have
    // had their turn.
    await monitor.keyboard.press('F6')
    await expect.poll(playheadUs).toBeGreaterThan(0)
    expect(await page.evaluate(() => (window as any).__ranFromMonitor)).toEqual(['seekEnd'])
    await expect(page.locator('.settings-panel')).toBeHidden()
    await expect(page.getByTestId('timeline-canvas').first()).toBeAttached()
  } finally { await app.close() }
})

test('one key switches owners as Chromium focus moves between preview and timeline', async () => {
  const { app, page } = await launchApp()
  try {
    await page.waitForSelector('.startup-titlebar')
    for (const action of ['togglePreviewSnap', 'toggleTailSnap']) {
      await invokeCmd(page, 'keybindings_set', { action, keys: ['F3'] })
    }
    await newProject(page, {
      parentFolder: tmpDir('weftcut-regions-'), name: 'Regions',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    const state = async () => {
      const prefs = await invokeCmd<{ preview_snap_enabled: boolean, tail_snap_enabled: boolean }>(page, 'app_settings_get')
      return { picture: prefs.preview_snap_enabled, clips: prefs.tail_snap_enabled }
    }
    const press = async (panel: string) => {
      const region = page.locator(`[data-focus-region="${panel}"]`).first()
      await region.focus()
      await expect(region).toBeFocused()
      await page.keyboard.press('F3')
    }
    const { picture, clips } = await state()
    await press('preview')
    await expect.poll(state).toEqual({ picture: !picture, clips })
    await press('timeline')
    await expect.poll(state).toEqual({ picture: !picture, clips: !clips })
  } finally { await app.close() }
})

test('a focused Attribute field does not stand between the user and a general command', async () => {
  const { app, page } = await launchApp()
  try {
    await page.waitForSelector('.startup-titlebar')
    // Before the project opens: a window learns of a new binding by a later event.
    await invokeCmd(page, 'keybindings_set', { action: 'toggleSafeAreaGuides', keys: ['F6'] })
    await invokeCmd(page, 'keybindings_set', { action: 'toggleAgentMode', keys: ['F7'] })
    await newProject(page, {
      parentFolder: tmpDir('weftcut-general-keys-'), name: 'General',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    const id = await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: 2_000_000 })
    await waitForHook(page, 'revealLayer')
    await page.evaluate((layerId) => (window as any).__weftcutTest.revealLayer({ layerId }), id)
    const clips = page.locator('.timeline-layer')
    await clips.first().click()
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight')

    const attribute = page.locator('[data-focus-region="attribute"]')
    const field = attribute.locator('input[inputmode]').first()
    await field.click()
    await expect(field).toBeFocused()
    const guides = async () => (await invokeCmd<{ safe_area_guides_visible: boolean }>(page, 'app_settings_get')).safe_area_guides_visible
    const before = await guides()
    await page.keyboard.press('F6')
    await expect.poll(guides).toBe(!before)

    // A cut belongs to the timeline, so leaving the field is not enough.
    await page.keyboard.press('Escape')
    await expect(attribute).toBeFocused()
    await page.keyboard.press(mod + '+B')
    await page.locator('[data-focus-region="timeline"]').first().focus()
    await expect(clips).toHaveCount(1)
    await page.keyboard.press(mod + '+B')
    await expect(clips).toHaveCount(2)

    // The agent view has no timeline to show an edit on.
    await page.keyboard.press('F7')
    await expect(page.locator('.agent-titlebar')).toBeVisible()
    await page.keyboard.press('m')
    await page.keyboard.press('F7')
    await expect(page.locator('.agent-titlebar')).toBeHidden()
    expect(JSON.stringify(await invokeCmd(page, 'project_summary'))).not.toMatch(/"markers":\[\{/)
  } finally { await app.close() }
})

test('the recording session acquires, replaces and releases system shortcuts', async () => {
  test.skip(process.platform === 'linux' && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'),
    'The desktop portal resolves registration asynchronously and may prompt for permission')
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-stop-'), name: 'Recording',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    const keys = ['Control+Shift+F7', 'Control+Shift+F8']
    const registered = () => app.evaluate(({ globalShortcut }, keys) =>
      keys.map(key => globalShortcut.isRegistered(key)), keys)
    const bind = (key: string) => invokeCmd(page, 'keybindings_set', { action: 'stopScreenRecording', keys: [key] })
    await bind(keys[0]!)
    expect(await registered()).toEqual([false, false])
    const id = await page.evaluate(() => crypto.randomUUID())
    const reply = await page.evaluate(id => window.api.screenRecording.begin({
      id, name: null, minimize: false, sourceId: null, control: null,
    }), id)
    try {
      expect(reply).toEqual({ kind: 'armed', stopShortcut: keys[0] })
      expect(await registered()).toEqual([true, false])
      await bind(keys[1]!)
      expect(await registered()).toEqual([false, true])
    } finally { await page.evaluate(id => window.api.screenRecording.cancel(id), id) }
    expect(await registered()).toEqual([false, false])
  } finally { await app.close() }
})

test('help menu opens the visual keyboard cheat sheet and follows physical keypresses', async ({}, info) => {
  const { app, page } = await launchApp({ locale: 'en-US' })
  try {
    await page.waitForSelector('.startup-titlebar')
    await newProject(page, {
      parentFolder: tmpDir('weftcut-sheet-'), name: 'CheatSheet',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    await page.getByRole('menuitem', { name: 'Help' }).or(page.getByRole('button', { name: 'Help' })).first().click()
    await page.getByText('Keyboard Shortcuts…').click()
    const dialog = page.getByRole('dialog', { name: 'Keyboard Shortcuts' })
    await expect(dialog).toBeVisible()
    await page.screenshot({ path: info.outputPath('cheat-sheet-base.png'), animations: 'disabled' })
    await page.keyboard.press('q')
    await expect(dialog.locator('[data-kbd-key="q"]')).toHaveClass(/is-selected/)
    await expect(dialog.locator('[data-sheet-action="deleteStartToPlayhead"]')).toBeVisible()
    await page.screenshot({ path: info.outputPath('cheat-sheet-q.png'), animations: 'disabled' })
    // A clicked button must not keep the focus: the next key press would turn
    // its focus ring on.
    for (const selector of ['[data-mod-pill]', '[data-kbd-key="m"]']) {
      await dialog.locator(selector).first().click()
      await page.keyboard.press('v')
      await expect(dialog.locator('[data-kbd-key="v"]')).toHaveClass(/is-selected/)
      await expect(dialog.locator('button:focus')).toHaveCount(0)
    }
    await dialog.getByRole('button', { name: 'Customize…' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('#settings-panel-keyboard')).toBeVisible()
  } finally { await app.close() }
})

test('a scrolled keyboard section title covers the top edge of the list', async () => {
  const { app, page } = await launchApp({ locale: 'en-US' })
  try {
    await page.locator('.startup-settings-toggle').click()
    await page.locator('#settings-tab-keyboard').click()
    const list = page.locator('.keybindings-list')
    await list.evaluate((el) => {
      const row = el.querySelectorAll('[data-scope-group="panel:timeline"] .keybindings-row')[3]!
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top
    })
    // Strictly past the edge: level with it, the two can round to different
    // device pixels and a row shows between them.
    await expect.poll(() => list.evaluate((el) => {
      const edge = el.getBoundingClientRect().top
      const title = el.querySelector('[data-scope-group="panel:timeline"] .keybindings-group-header')!.getBoundingClientRect()
      return title.top < edge && title.bottom > edge
    })).toBe(true)
  } finally { await app.close() }
})

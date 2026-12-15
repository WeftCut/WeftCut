import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { dockPanel, invokeCmd, launchApp, newProject, tmpDir } from './helpers/driver'
import type { AgentActivitySnapshot } from '../../src/shared/agent-activity'

test('agent panel separates views, work sessions and connection lifetime', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  const clients: Client[] = []
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-agent-panel-'), name: 'agent-panel', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.locator('.splash-screen')).toHaveCount(0, { timeout: 15_000 })
    const snapshot = () => invokeCmd<AgentActivitySnapshot>(page, 'agent_activity_snapshot', {})
    const menu = async (label: RegExp) => {
      await page.locator('.menu-trigger').nth(2).click()
      await page.locator('.app-menu-item').filter({ hasText: label }).click()
    }
    await menu(/^Enter Agent Mode$/)
    await expect(page.locator('.agent-mode-shell')).toBeVisible()
    expect((await snapshot()).session).toBeNull()
    expect((await snapshot()).checkpoints).toHaveLength(0)
    await page.locator('.agent-exit-button').click()
    await expect(page.locator('.agent-mode-shell')).toHaveCount(0)

    const info = await page.evaluate(() => (window as any).api.mcp.getInfo()) as { url: string; bearer_token: string }
    const connect = async (name: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } })
      const client = new Client({ name, version: '1.0' })
      await client.connect(transport); clients.push(client)
      return { client, transport }
    }
    const { client, transport } = await connect('Panel test agent')
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })
    const trackResource = await client.readResource({ uri: 'project://tracks' })
    const trackId = JSON.parse((trackResource.contents[0] as { text: string }).text)[0].track_id as string
    expect((await call('begin_agent_session', { reason: 'Interview rough cut' })).isError).not.toBe(true)
    await expect(page.locator('.agent-mode-shell')).toBeVisible()
    // One status row: the session's reason is its live state, End beside it.
    const statusRow = page.locator('.agent-status-row')
    await expect(statusRow.getByRole('status')).toHaveText('Interview rough cut')
    await expect(statusRow.getByRole('button', { name: 'End work session', exact: true })).toBeVisible()
    const first = (await snapshot()).session!
    // The session took the undo lock with its reason; the panel offers Unlock.
    await expect(page.locator('.agent-history-lock').getByRole('button', { name: 'Unlock undo', exact: true })).toBeVisible()
    await page.locator('.agent-exit-button').click()
    expect((await snapshot()).session?.id).toBe(first.id)
    expect((await snapshot()).lock_reason).toBe('Interview rough cut')
    await menu(/^Agent$/)
    await expect(dockPanel(page, 'agent')).toHaveCount(1)
    await call('begin_agent_session', { reason: 'Retry begin' })
    // Witness: the repeat's finished row in the docked panel. Main publishes it
    // after begin() returns, so a view switch sent from begin() lands first.
    const retry = (await snapshot()).activities.filter(a => a.tool === 'begin_agent_session').at(-1)!
    await expect(dockPanel(page, 'agent').locator(`.agent-activity.state-done[data-agent-anchor="${retry.id}"]`)).toHaveCount(1)
    await expect(page.locator('.agent-mode-shell')).toHaveCount(0)
    expect((await snapshot()).checkpoints).toHaveLength(1)
    const other = await connect('Second client')
    expect((await other.client.callTool({ name: 'begin_agent_session', arguments: { reason: 'Other work' } })).isError).toBe(true)
    await other.client.readResource({ uri: 'project://settings' })

    await call('add_layers', { layers: [{ track_id: trackId, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: { r: 28, g: 76, b: 128, a: 255 } } }] })
    await client.readResource({ uri: 'project://settings' })
    await client.readResource({ uri: 'project://tracks' })
    // The owner's own restore passes its own lock.
    expect((await call('restore_checkpoint', { checkpoint_id: first.checkpoint_id })).isError).not.toBe(true)
    await expect.poll(async () => (await snapshot()).activities.some(a => a.effect === 'reverted')).toBe(true)
    const count = (await snapshot()).activities.length
    await invokeCmd(page, 'log_clear', {})
    expect((await snapshot()).activities.length).toBe(count)
    await page.screenshot({ path: testInfo.outputPath('agent-panel-editor.png') })
    await page.getByRole('button', { name: 'End work session', exact: true }).click()
    await expect.poll(async () => (await snapshot()).session).toBeNull()
    await expect(page.locator('.agent-mode-shell')).toHaveCount(0)
    await call('add_layers', { layers: [{ track_id: trackId, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: { r: 51, g: 102, b: 153, a: 255 } } }] })
    expect((await snapshot()).activities.at(-1)?.session_id).toBeNull()

    await call('begin_agent_session', { reason: 'Check the result' })
    expect((await call('end_agent_session')).isError).not.toBe(true)
    expect((await snapshot()).session).toBeNull()
    expect((await snapshot()).lock_reason).toBeNull()
    expect((await call('end_agent_session')).isError).not.toBe(true)
    await expect(page.locator('.agent-mode-shell')).toBeVisible()

    await call('begin_agent_session', { reason: 'Final review' })
    await expect(page.locator('.agent-mode-shell')).toBeVisible()
    await page.getByRole('button', { name: 'MCP service ready' }).click()
    await expect(page.locator('.agent-connection-details')).toContainText('Panel test agent')
    await page.screenshot({ path: testInfo.outputPath('agent-panel-view.png') })
    await transport.terminateSession()
    await expect.poll(async () => (await snapshot()).session).toBeNull()
    expect((await snapshot()).lock_reason).toBeNull()
    expect((await snapshot()).sessions.at(-1)?.end_reason).toBe('disconnected')
    const shell = page.locator('.agent-mode-shell')
    await expect(shell).toBeVisible()
    // Locate is an editor action: an expanded row in the agent view whose
    // layer still exists offers none (the editor's row would).
    const added = (await snapshot()).activities.filter(a => a.tool === 'add_layers' && a.session_id === null).at(-1)!
    expect(added.affected.some(r => r.kind === 'Layer')).toBe(true)
    const addedRow = shell.locator(`.agent-activity[data-agent-anchor="${added.id}"]`)
    await addedRow.locator('.agent-activity-main').click()
    await expect(addedRow.locator('.agent-activity-details')).toContainText('add_layers')
    await expect(shell.getByRole('button', { name: 'Locate object' })).toHaveCount(0)
  } finally {
    await Promise.allSettled(clients.map(c => c.close()))
    await app.close()
  }
})

test('tacks: listed in the panel, chipped in the review lane, converted into one undoable marker', async () => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  let client: Client | null = null
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-agent-tacks-'), name: 'agent-tacks', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.locator('.splash-screen')).toHaveCount(0, { timeout: 15_000 })
    const info = await page.evaluate(() => (window as any).api.mcp.getInfo()) as { url: string; bearer_token: string }
    client = new Client({ name: 'Tack test agent', version: '1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }))
    const created = await client.callTool({ name: 'create_tacks', arguments: { tacks: [{ label: 'Long pause', body: 'Keep the breath?', kind: 'question', t_us: 0, t_end_us: 1_000_000 }] } })
    expect(created.isError).not.toBe(true)
    const markers = async () => {
      const s = await invokeCmd<{ root_id: string; compositions: Record<string, { markers: Array<{ label: string; note: string }> }> }>(page, 'project_summary', {})
      return s.compositions[s.root_id]!.markers
    }

    // The tack is a chip in the Review lane, a row of its own under the marker
    // lane; the marker lane holds no tack.
    const lane = page.getByTestId('timeline-review-lane')
    await expect(lane.getByTestId('timeline-tack')).toHaveCount(1)
    await expect(page.getByTestId('timeline-marker-lane').getByTestId('timeline-tack')).toHaveCount(0)
    const markerBox = (await page.getByTestId('timeline-marker-lane').boundingBox())!
    expect((await lane.boundingBox())!.y).toBeGreaterThanOrEqual(markerBox.y + markerBox.height - 1)
    // The Quick Actions Tacks switch turns tacks off and takes the row with it;
    // the View menu turns them back on.
    const tacksSwitch = page.locator('[data-quick-action="toggleTacksShown"]')
    await expect(tacksSwitch).toHaveAttribute('aria-pressed', 'true')
    await tacksSwitch.click()
    await expect(tacksSwitch).toHaveAttribute('aria-pressed', 'false')
    await expect(lane).toHaveCount(0)
    await expect(page.getByTestId('timeline-tack')).toHaveCount(0)
    await page.locator('.menu-trigger').nth(2).click()
    await page.locator('.app-menu-item').filter({ hasText: /^Tacks$/ }).click()
    await expect(lane.getByTestId('timeline-tack')).toHaveCount(1)

    // A chip click opens the Agent panel on its Tacks tab with the row selected
    // and expanded.
    const chip = page.getByTestId('timeline-tack')
    await chip.click()
    await expect(chip).toHaveAttribute('data-selected', 'true')
    await expect(dockPanel(page, 'agent')).toHaveCount(1)
    await expect(page.getByRole('tab', { name: /Tacks/ })).toHaveAttribute('aria-selected', 'true')
    const row = page.locator('.agent-tack[data-selected="true"]')
    await expect(row).toContainText('Long pause')
    await expect(row.locator('.agent-tack-main')).toHaveAttribute('aria-expanded', 'true')
    const wash = page.locator('[data-testid="review-focus-wash"][data-kind="tack"]')
    await expect(wash.first()).toBeAttached()
    // Bare lane lets the focus go: no selected chip, no wash.
    const laneBox = (await lane.boundingBox())!
    await lane.click({ position: { x: Math.min(laneBox.width - 10, 600), y: 4 } })
    await expect(chip).not.toHaveAttribute('data-selected', 'true')
    await expect(wash).toHaveCount(0)
    // Collapsing the open row keeps focus cleared; reopening it focuses the tack
    // again — chip solid, range washed over the lanes.
    await page.locator('.agent-tack .agent-tack-main').click()
    await expect(page.locator('.agent-tack .agent-tack-main')).toHaveAttribute('aria-expanded', 'false')
    await expect(chip).not.toHaveAttribute('data-selected', 'true')
    await page.locator('.agent-tack .agent-tack-main').click()
    await expect(chip).toHaveAttribute('data-selected', 'true')
    await expect(wash.first()).toBeAttached()
    await page.getByRole('button', { name: 'Convert to marker' }).click()
    await expect(page.locator('.agent-tack')).toHaveCount(0)
    await expect.poll(markers).toEqual([expect.objectContaining({ label: 'Long pause', note: 'Keep the breath?' })])
    await invokeCmd(page, 'project_undo', {})
    await expect.poll(markers).toEqual([])
    expect((await invokeCmd<AgentActivitySnapshot>(page, 'agent_activity_snapshot', {})).tacks).toEqual([])
  } finally {
    await client?.close()
    await app.close()
  }
})

test('changes: adding a clip extends a confirmed agent edit and both revert together', async () => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  let client: Client | null = null
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-agent-changes-'), name: 'agent-changes', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await expect(page.locator('.splash-screen')).toHaveCount(0, { timeout: 15_000 })
    const info = await page.evaluate(() => (window as any).api.mcp.getInfo()) as { url: string; bearer_token: string }
    client = new Client({ name: 'Change test agent', version: '1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }))
    const call = (name: string, args: Record<string, unknown> = {}) => client!.callTool({ name, arguments: args })
    const trackResource = await client.readResource({ uri: 'project://tracks' })
    const trackId = JSON.parse((trackResource.contents[0] as { text: string }).text)[0].track_id as string

    // An unlocked session leaves the editor free to edit and revert.
    expect((await call('begin_agent_session', { reason: 'Add a title card', lock: false })).isError).not.toBe(true)
    await expect(page.locator('.agent-mode-shell')).toBeVisible()
    expect((await call('add_layers', { layers: [{ track_id: trackId, t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'color', color: { r: 28, g: 76, b: 128, a: 255 } } }] })).isError).not.toBe(true)
    await expect(page.getByRole('tab', { name: /Changes/ })).toHaveText('Changes1')
    await expect(page.getByTestId('mini-change')).toHaveCount(1)
    await page.locator('.agent-exit-button').click()
    await expect(page.locator('.agent-mode-shell')).toHaveCount(0)

    // Editor: the clip carries the added mark, and the bell's notification
    // center counts it; its row opens the review.
    await expect(page.locator('[data-testid="review-clip-mark"][data-review-mark="added"]')).toHaveCount(1)
    const bell = page.locator('.status-bar').getByTestId('status-bar-bell')
    const reviewRow = page.getByTestId('attention-center').locator('[data-attention="review"]')
    const agentTab = (name: string | RegExp) => page.locator('.agent-panel-tabs').getByRole('tab', { name })
    /** The review row as the bell lists it now; the popover is closed again after. */
    const bellReviewRows = async (count: number) => {
      await bell.click()
      await expect(page.getByTestId('attention-center')).toBeVisible()
      await expect(reviewRow).toHaveCount(count)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('attention-center')).toHaveCount(0)
    }
    /** The bell's count with the review off screen: the bell leaves the review
     *  out while the Changes list shows, so look from Activity, then go back. */
    const expectReviewRows = async (count: number) => {
      await agentTab('Activity').click()
      await bellReviewRows(count)
      await agentTab(/Changes/).click()
      await expect(agentTab(/Changes/)).toHaveAttribute('aria-selected', 'true')
    }
    await bell.click()
    await expect(reviewRow).toContainText('1 change to review')
    await reviewRow.getByRole('button', { name: 'Open review' }).click()
    await expect(page.getByTestId('attention-center')).toHaveCount(0)
    await expect(dockPanel(page, 'agent')).toHaveCount(1)
    await expect(page.getByRole('tab', { name: /Changes/ })).toHaveAttribute('aria-selected', 'true')
    // Read range first: one changed range, closed until it is opened. A clip
    // on an empty timeline makes the film longer: it reads as an insertion.
    const spot = page.locator('.agent-range-spot')
    await expect(spot).toHaveCount(1)
    await expect(spot.locator('.agent-range-spot-head')).toHaveText('Inserted 1.0 s')
    await expect(page.locator('.agent-change')).toHaveCount(0)
    // The list is on screen now, so the bell no longer points at it.
    await bellReviewRows(0)

    // Its count pill opens it onto the change; a press on its row steps to
    // it: its clip is ringed and its range washed.
    await spot.locator('.agent-range-spot-expand').click()
    await expect(page.locator('.agent-change')).toHaveCount(1)
    await expect(page.locator('.agent-change')).toContainText('Added')
    await page.locator('.agent-change .agent-change-main').click()
    await expect(page.locator('.agent-change')).toHaveAttribute('data-selected', 'true')
    const ring = page.locator('[data-layer-id] [data-testid="review-focus-outline"][data-focus="change"]')
    await expect(ring).toHaveCount(1)
    await expect(page.locator('[data-testid="review-focus-wash"][data-kind="change"]').first()).toBeAttached()

    await spot.getByRole('button', { name: 'Mark as confirmed' }).click()
    await expect(spot.getByRole('button', { name: 'Mark as unconfirmed' })).toBeVisible()
    const userLayer = await invokeCmd<string>(page, 'add_color_layer', {
      trackId, tStartUs: 1_000_000, durationUs: 1_000_000, color: { r: 84, g: 42, b: 16, a: 255 },
    })
    const userClip = page.locator(`[data-layer-id="${userLayer}"]`).first()
    await expect(userClip).toBeAttached()
    await expect(spot.locator('.agent-range-spot-head')).toHaveText('Inserted 2.0 s')
    await expect(spot.getByRole('button', { name: 'Mark as confirmed' })).toBeVisible()

    await page.getByRole('button', { name: 'Revert all' }).click()
    await expect(userClip).not.toBeAttached()
    await expect(spot).toHaveCount(0)
    await expect(page.getByTestId('review-clip-mark')).toHaveCount(0)
    await expectReviewRows(0)
    // Both edits belong to the same undo step.
    await invokeCmd(page, 'project_undo', {})
    await expect(userClip).toBeAttached()
    await expect(page.locator('[data-testid="review-clip-mark"][data-review-mark="added"]')).toHaveCount(2)
    await expectReviewRows(1)
    await invokeCmd(page, 'project_redo', {})
    await expect(spot).toHaveCount(0)
    await expect(userClip).not.toBeAttached()
    await invokeCmd(page, 'project_undo', {})
    await expect(spot.locator('.agent-range-spot-head')).toHaveText('Inserted 2.0 s')

    // Approve all: the list, the highlight and the count go together.
    await page.getByRole('button', { name: 'Approve all' }).click()
    await expect(spot).toHaveCount(0)
    await expect(userClip).toBeAttached()
    await expect(page.getByTestId('review-clip-mark')).toHaveCount(0)
    await expectReviewRows(0)
  } finally {
    await client?.close()
    await app.close()
  }
})

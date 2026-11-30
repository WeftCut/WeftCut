// e2e gate: the L2 raster GC must NEVER delete on-disk motif frames while a
// motif layer is unresolvable (catalog sync lost the race with project open /
// transient list_motifs failure / its folder under Motifs/ temporarily
// missing) — "can't resolve" is not "orphaned". Path under test: the renderer's bake plan
// (`planMotifPreparation`) sets `collect` false whenever `collectLiveRasterKeys`
// reports an unresolved Motif; main's `MotifBakeCoordinator` removes
// unreferenced `Cache/raster/<hash>` dirs only for a `collect` plan, after
// discovery (`MotifFrameStore.collect`, wired in src/main/motif/bakeWorkspace.ts).
// Deleting on a guess is unrecoverable: a full re-bake costs tens of minutes
// of serial capture time. The control half pins the other side: with every
// motif resolvable, a genuinely unreferenced hash dir IS reclaimed.

import { test, expect, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launchApp, newProject, waitForHook, tmpDir } from './helpers/driver'
import { createMotif } from './helpers/motif'

const MANIFEST = { name: 'E2E Raster GC Motif', version: 1, size: [320, 320], default_duration_s: 4, props_schema: {} }
const MOTIF_HTML =
  `<!doctype html><html><head><meta charset="utf-8">` +
  `<style>html,body{margin:0;background:transparent}#box{width:320px;height:320px;background:#8866cc}</style>` +
  `</head><body><div id="box"></div>` +
  `<script>motif.define({ setup() {} });</script>` +
  `</body></html>`

function invoke(page: import('@playwright/test').Page, channel: string, args: unknown) {
  return page.evaluate(
    ([c, a]) => (window as any).api.backend.invoke(c, a),
    [channel, args] as const,
  )
}

async function reopen(page: import('@playwright/test').Page, projectPath: string): Promise<void> {
  const r = await page.evaluate(
    (p) =>
      (window as any).__weftcutTest
        .motifReopenProject({ path: p })
        .then(() => ({ ok: true }))
        .catch((e: unknown) => ({ ok: false, error: String(e) })),
    projectPath,
  )
  if (!r.ok) throw new Error('motifReopenProject failed: ' + r.error)
}

/** Record, in main, the `collect` flag of every `motif_bake_reconcile` plan
 *  main has answered. Main collects only for a plan that says `collect`, after
 *  that plan's discovery, and answers the plan when both are done, so an
 *  answered plan is the witness that its GC decision was carried out. */
async function recordAnsweredPlans(app: ElectronApplication): Promise<() => Promise<boolean[]>> {
  await app.evaluate(({ ipcMain }) => {
    const answered: boolean[] = []
    ;(globalThis as any).__rasterGcPlans = answered
    for (const channel of ['backend:invoke', 'backend:invokePublished']) {
      const handler = ipcMain._invokeHandlers.get(channel)!
      ipcMain._invokeHandlers.set(channel, async (event: any, request: any) => {
        const answer = await handler(event, request)
        if (request.channel === 'motif_bake_reconcile') answered.push(request.args.plan.collect === true)
        return answer
      })
    }
  })
  return () => app.evaluate(() => [...(globalThis as any).__rasterGcPlans] as boolean[])
}

test('@serial raster GC keeps frames when a motif is unresolvable, reclaims true orphans', async () => {
  test.setTimeout(180_000)
  const userData = tmpDir('weftcut-e2e-raster-gc-userdata-')
  let { app, page } = await launchApp({ userDataDir: userData })
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-e2e-raster-gc-proj-'),
      name: 'raster-gc',
      canvas: { width: 320, height: 320, fpsNum: 30, fpsDen: 1 },
    })
    await waitForHook(page, 'addMotifLayer')
    await waitForHook(page, 'motifReopenProject')
    const projectPath = (await invoke(page, 'workspace_dir', {})) as string

    const motifId = await createMotif(page, MANIFEST, MOTIF_HTML)
    const added = await page.evaluate(
      (id) =>
        (window as any).__weftcutTest
          .addMotifLayer({ motifId: id, durationUs: 2_000_000 })
          .then((layerId: string) => ({ ok: true, layerId }))
          .catch((e: unknown) => ({ ok: false, error: String(e) })),
      motifId,
    )
    if (!added.ok) throw new Error('addMotifLayer failed: ' + added.error)

    const orphanDir = path.join(projectPath, 'Cache', 'raster', 'deadbeef')
    const seedOrphan = () => {
      mkdirSync(orphanDir, { recursive: true })
      writeFileSync(path.join(orphanDir, '0.png'), Buffer.from('x'))
    }

    // Control: every motif resolvable → a hash dir no live key references IS
    // reclaimed. Hydrate + GC are fire-and-forget after the open, so wait for
    // main to answer a collecting plan before looking at the disk.
    const controlPlans = await recordAnsweredPlans(app)
    seedOrphan()
    await reopen(page, projectPath)
    await expect.poll(async () => (await controlPlans()).includes(true), {
      timeout: 60_000,
      message: 'main never answered a collecting plan with every motif resolvable',
    }).toBe(true)
    // Still a poll: a plan answered before the reopen may be the one seen, and
    // the reopen's own plan is the one that finds the sentinel.
    await expect.poll(() => existsSync(orphanDir), {
      timeout: 30_000,
      message: 'a collecting plan was answered but the unreferenced hash dir survived',
    }).toBe(false)

    // The motif becomes UNRESOLVABLE (its folder gone from the project's
    // Motifs/ — models any transient catalog gap at open). Reopen: GC must skip, and
    // even a dir it would otherwise collect must survive.
    // Stop the previous session before seeding: its still-valid GC may run
    // again after the control's first deletion and reclaim our new sentinel
    // while its catalog still resolves the motif. That is not the reopen
    // behavior this test measures.
    await app.close()
    rmSync(path.join(projectPath, 'Motifs', motifId), { recursive: true, force: true })
    seedOrphan()
    ;({ app, page } = await launchApp({ userDataDir: userData }))
    await waitForHook(page, 'motifReopenProject')
    // The plans main has answered are the witness: there is one, and none
    // asked to collect.
    const answeredPlans = await recordAnsweredPlans(app)
    await reopen(page, projectPath)
    await expect.poll(async () => (await answeredPlans()).length, { timeout: 30_000 }).toBeGreaterThan(0)
    expect(await answeredPlans(), 'a plan asked main to collect while a motif layer was unresolvable').not.toContain(true)
    expect(
      existsSync(orphanDir),
      'GC deleted raster frames while a motif layer was unresolvable',
    ).toBe(true)
  } finally {
    await app.close()
  }
})

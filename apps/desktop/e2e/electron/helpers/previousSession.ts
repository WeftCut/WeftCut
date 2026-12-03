import fs from 'node:fs'
import path from 'node:path'
import { expect, type Page } from '@playwright/test'

/** Read one file of a recorded session, or '' when it is absent. */
function readSessionFile(dir: string, name: string): string {
  try { return fs.readFileSync(path.join(dir, name), 'utf8') } catch { return '' }
}

/** After a same-profile relaunch: the app found nothing wrong with the session
 * before it, the one the test ended with `app.close()`, a normal quit. If it
 * did, the startup notice is open and covers the editor, so every later
 * pointer or menu step fails for that reason alone. The failure message
 * carries the session's marker and each of its `failure` log lines
 * (`DiagnosticsStore.failure`), which name the process that went. */
export async function expectCleanPreviousSession(page: Page, userDataDir: string): Promise<void> {
  const previous = (await page.evaluate(() => window.api.diagnostics.summary())).previousSession
  let evidence = ''
  if (previous) {
    // An unpackaged build keeps its sessions under `diagnostics-dev` (main/diagnostics.ts).
    const dir = path.join(userDataDir, 'diagnostics-dev', previous.id)
    const failures = (readSessionFile(dir, 'events.previous.jsonl') + readSessionFile(dir, 'events.jsonl'))
      .split('\n').filter(line => {
        try { return (JSON.parse(line) as { failure?: unknown }).failure === true } catch { return false }
      })
    evidence = [`session.json: ${readSessionFile(dir, 'session.json').trim()}`, ...failures].join('\n')
  }
  expect(previous, `the normal quit before this launch was recorded as ${previous?.reason}:\n${evidence}`).toBeNull()
}

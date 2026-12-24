import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { installFolder, insideInstallFolder, pickOutsideInstallFolder, pickOutsideInstallFolderSync } from './installFolder'

// Host-valid absolute paths (C:\apps\WeftCut on Windows, /apps/WeftCut on POSIX).
const INSTALL = path.resolve('/apps/WeftCut')
const INSIDE = path.join(INSTALL, 'Saves')
const OUTSIDE = path.resolve('/projects')

describe('installFolder', () => {
  it('is the folder holding the executable on Windows and Linux', () => {
    const execPath = path.join(INSTALL, 'WeftCut.exe')
    expect(installFolder({ packaged: true, platform: 'win32', execPath })).toBe(INSTALL)
    expect(installFolder({ packaged: true, platform: 'linux', execPath })).toBe(INSTALL)
  })

  it('is the whole bundle on macOS, which its updater swaps', () => {
    const bundle = path.resolve('/Applications/WeftCut.app')
    const execPath = path.join(bundle, 'Contents', 'MacOS', 'WeftCut')
    expect(installFolder({ packaged: true, platform: 'darwin', execPath })).toBe(bundle)
  })

  it('is none for an unpackaged run, which no installer owns', () => {
    expect(installFolder({ packaged: false, platform: 'win32', execPath: path.join(INSTALL, 'electron.exe') })).toBeNull()
  })
})

describe('insideInstallFolder', () => {
  it('refuses the folder itself and anything under it', () => {
    expect(insideInstallFolder(INSTALL, INSTALL)).toBe(true)
    expect(insideInstallFolder(INSTALL, path.join(INSIDE, 'Project', 'project.wcpr'))).toBe(true)
  })

  it('allows a sibling whose name starts with the install folder name', () => {
    expect(insideInstallFolder(INSTALL, path.resolve('/apps/WeftCut Saves'))).toBe(false)
  })

  it('allows everything when there is no install folder', () => {
    expect(insideInstallFolder(null, INSIDE)).toBe(false)
  })
})

describe('pickOutsideInstallFolder', () => {
  it('asks again after a refused pick and answers the next one outside', async () => {
    const picks = [INSIDE, OUTSIDE]
    const refused: string[] = []
    const picked = await pickOutsideInstallFolder(INSTALL, async () => picks.shift()!, async (p) => { refused.push(p); return true })
    expect(picked).toBe(OUTSIDE)
    expect(refused).toEqual([INSIDE])
  })

  it('cancels when the user gives up at the refusal', async () => {
    const picked = await pickOutsideInstallFolder(INSTALL, async () => INSIDE, async () => false)
    expect(picked).toBeNull()
  })

  it('passes a cancelled pick through without a refusal', async () => {
    let refusals = 0
    const picked = await pickOutsideInstallFolder(INSTALL, async () => null, async () => { refusals++; return true })
    expect(picked).toBeNull()
    expect(refusals).toBe(0)
  })

  it('the synchronous form follows the same rule', () => {
    const picks = [INSIDE, OUTSIDE]
    expect(pickOutsideInstallFolderSync(INSTALL, () => picks.shift()!, () => true)).toBe(OUTSIDE)
    expect(pickOutsideInstallFolderSync(INSTALL, () => INSIDE, () => false)).toBeNull()
  })
})

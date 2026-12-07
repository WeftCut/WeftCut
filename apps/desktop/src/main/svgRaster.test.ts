import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { rasterizeSvg, rasterSize, SVG_RASTER_LONG_EDGE, svgIntrinsicSize } from './svgRaster'
import { errno } from './state/__tests__/fixtures/memAtomicIo'
import { createActor } from './state/actor'
import { seededGen } from './state/ids'
import { createMediaImporter, type MediaImportDeps } from './state/mediaImport'
import { blankProject } from './state/model'

const renames = vi.hoisted(() => ({ blocked: false }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (renames.blocked) throw errno('EPERM')
    fs.renameSync(from, to)
  }
  return { ...fs, renameSync, default: { ...fs, renameSync } }
})
// A page that draws every SVG to the same PNG.
vi.mock('electron', () => ({
  session: { fromPartition: () => ({ webRequest: { onBeforeRequest: () => {} } }) },
  BrowserWindow: class {
    webContents = { executeJavaScript: async () => `data:image/png;base64,${Buffer.from('png bytes').toString('base64')}` }
    async loadURL() {}
    destroy() {}
  },
}))

const roots: string[] = []
function temp(): string { const dir = mkdtempSync(path.join(tmpdir(), 'svg-raster-')); roots.push(dir); return dir }
afterEach(() => {
  renames.blocked = false
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SVG on import', () => {
  it('reads an SVG\'s own size from width and height, else its viewBox', () => {
    expect(svgIntrinsicSize('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300px">')).toEqual({ width: 400, height: 300 })
    expect(svgIntrinsicSize('<?xml version="1.0"?>\n<svg viewBox="0 0 900 760" width="100%">')).toEqual({ width: 900, height: 760 })
    expect(svgIntrinsicSize('<svg width="10cm" height="5cm" viewBox="0,0,200,100">')).toEqual({ width: 200, height: 100 })
    expect(svgIntrinsicSize('<svg>')).toBeNull()
    expect(svgIntrinsicSize('<html></html>')).toBeNull()
  })

  it('draws the long edge at the raster size and keeps the aspect ratio', () => {
    const edge = SVG_RASTER_LONG_EDGE
    expect(rasterSize({ width: 900, height: 760 })).toEqual({ width: edge, height: Math.round(edge * 760 / 900) })
    expect(rasterSize({ width: 100, height: 400 })).toEqual({ width: Math.round(edge * 100 / 400), height: edge })
  })

  it('imports the PNG an SVG becomes, and refuses an SVG where nothing can draw it', async () => {
    const probed: string[] = []
    const idGen = seededGen()
    const actor = createActor({ initial: blankProject(idGen, 'SVG import'), idGen })
    const unexpected = async (): Promise<never> => { throw new Error('An unsuccessful SVG import must not reach this stage') }
    const deps: MediaImportDeps = {
      statPath: () => ({ kind: 'file', readable: true }),
      compute: {
        probeMedia: async (p: string) => { probed.push(p); throw new Error('stop') },
        hashMediaSource: unexpected,
      },
      enqueueDerivatives: unexpected,
      enqueueWorkspaceCopy: unexpected,
      workspaceDir: () => null,
      actor,
    }
    await expect(createMediaImporter(deps).ensureImported('/w/brain.SVG')).rejects.toThrow(/is an SVG, which this host cannot draw/)
    await expect(createMediaImporter({ ...deps, rasterizeSvg: async () => '/cache/svg-import/k/brain.png' }).ensureImported('/w/brain.svg')).rejects.toThrow(/probing \/cache\/svg-import\/k\/brain.png failed/)
    expect(probed).toEqual(['/cache/svg-import/k/brain.png'])
    await expect(createMediaImporter({ ...deps, rasterizeSvg: async () => { throw new Error('not an SVG this app can draw') } }).ensureImported('/w/bad.svg')).rejects.toThrow(/drawing \/w\/bad.svg failed: not an SVG/)
    expect(actor.snapshot().media_pool).toEqual({})
  })

  it('a drawing another process blocks from saving leaves no PNG and no temp in the cache, so the next import draws it again', async () => {
    const svg = path.join(temp(), 'brain.svg'), cache = temp()
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
    renames.blocked = true
    await expect(rasterizeSvg(svg, cache)).rejects.toThrow('EPERM')
    const [key] = readdirSync(cache)
    expect(readdirSync(path.join(cache, key!))).toEqual([])
    renames.blocked = false
    const png = await rasterizeSvg(svg, cache)
    expect(readdirSync(path.dirname(png))).toEqual([path.basename(png)])
  })
})

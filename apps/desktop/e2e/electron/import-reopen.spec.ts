import { expect, test } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, invokeCmd, tmpDir } from './helpers/driver'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ffmpeg = process.env.FFMPEG ?? path.join(desktop, 'resources/ffmpeg', process.platform === 'win32' ? 'win/ffmpeg.exe' : process.platform === 'darwin' ? 'mac/ffmpeg' : 'linux/ffmpeg')

test('reopening adopts audio caches without rebuilding and close ends import admission', async () => {
  const folder = tmpDir('weftcut-import-reopen-')
  const source = path.join(folder, 'source.wav')
  const wav = Buffer.alloc(96044)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(96000, 40); fs.writeFileSync(source, wav)
  const { app, page } = await launchApp()
  try {
    const workspace = await invokeCmd<string>(page, 'project_new_workspace', {
      parentFolder: folder, name: 'reopen', width: 320, height: 240, fpsNum: 30, fpsDen: 1,
    })
    await page.evaluate(() => {
      const state = window as any
      state.__importEvents = []
      for (const event of ['media:job_started', 'media:job_complete', 'media:job_error', 'import:complete']) {
        window.api.on(event, (payload: unknown) => state.__importEvents.push({ event, payload }))
      }
    })
    const mediaId = await invokeCmd<string>(page, 'import_media', { path: source })
    const events = () => page.evaluate(() => (window as any).__importEvents as Array<{ event: string; payload: any }>)
    await expect.poll(async () => (await events()).filter(e => e.event === 'media:job_complete').length).toBe(2)
    await expect.poll(async () => (await events()).some(e => e.event === 'import:complete')).toBe(true)
    expect((await events()).filter(e => e.event === 'media:job_error')).toEqual([])
    await invokeCmd(page, 'project_save')
    const saved = JSON.parse(fs.readFileSync(path.join(workspace, 'project.wcpr'), 'utf8'))
    expect(saved.media_pool[mediaId].path_rel).toBe('Media/source.wav')
    // Cache paths are runtime state (ADR 0175): taken from the jobs that wrote them.
    const landed = (kind: string) => events().then(all =>
      all.find(e => e.event === 'media:job_complete' && e.payload.kind === kind)?.payload.path as string)
    const caches = [await landed('conform'), await landed('waveform')]
    const before = caches.map(p => fs.statSync(p).mtimeMs)
    await page.evaluate(() => { (window as any).__importEvents = [] })
    await invokeCmd(page, 'project_open', { path: workspace })
    // The open reads the cache before the project is shown.
    const reopened = await invokeCmd<{ media: Array<{ id: string; conform_path: string | null }> }>(page, 'project_summary')
    expect(reopened.media.find(m => m.id === mediaId)?.conform_path).toBe(caches[0])
    await expect.poll(async () => (await events()).filter(e => e.event === 'media:job_complete').length).toBe(2)
    expect((await events()).filter(e => e.event === 'media:job_started' || e.event === 'media:job_error')).toEqual([])
    expect(caches.map(p => fs.statSync(p).mtimeMs)).toEqual(before)
    await invokeCmd(page, 'project_close')
    await expect(invokeCmd(page, 'import_media', { path: source })).rejects.toThrow(/cancelled|closed|project/i)
  } finally { await app.close() }
})

test('a project saved before levels were probed records each video level after it is opened', async () => {
  const folder = tmpDir('weftcut-level-fill-')
  const source = path.join(folder, 'clip.mp4')
  const made = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], { encoding: 'utf8' })
  expect(made.status, made.stderr).toBe(0)
  const { app, page } = await launchApp()
  try {
    const workspace = await invokeCmd<string>(page, 'project_new_workspace', {
      parentFolder: folder, name: 'levels', width: 320, height: 180, fpsNum: 30, fpsDen: 1,
    })
    await page.evaluate(() => {
      const state = window as any
      state.__imported = false
      window.api.on('import:complete', () => { state.__imported = true })
    })
    const mediaId = await invokeCmd<string>(page, 'import_media', { path: source })
    await expect.poll(() => page.evaluate(() => (window as any).__imported as boolean), { timeout: 30_000 }).toBe(true)
    await invokeCmd(page, 'project_save')
    await invokeCmd(page, 'project_close')
    const file = path.join(workspace, 'project.wcpr')
    const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).media_pool[mediaId].metadata.video as Record<string, unknown>
    const level = stored().level
    expect(level, 'the import probes the level').toEqual(expect.any(Number))
    // The file as a build before levels wrote it: the stream without the key.
    const old = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete old.media_pool[mediaId].metadata.video.level
    fs.writeFileSync(file, JSON.stringify(old))
    expect(stored()).not.toHaveProperty('level')
    await invokeCmd(page, 'project_open', { path: workspace })
    await expect.poll(() => stored().level, { timeout: 30_000 }).toBe(level)
  } finally { await app.close() }
})

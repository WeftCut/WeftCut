// Screen recording closed loop on a real display capture: File → Record
// Screen… → Start closes the prompt, the work pill pauses, resumes and stops
// the recording, and a constant-frame-rate MP4 without the paused time lands
// in the project's Media/ folder and in the media pool (ADR 0194).
import { test, expect } from '@playwright/test'
import { launchApp, newProject, invokeCmd, tmpDir } from './helpers/driver'
import { METER_FLOOR_DB } from '../../src/renderer/panels/useMasterMeterDisplay'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

/// The first video stream's fields; throws when ffprobe is missing or fails,
/// so the frame-rate assertions are never skipped silently.
function probeVideoStream(file: string, entries: string): Record<string, string> {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', `stream=${entries}`, '-of', 'default=nw=1', file], { encoding: 'utf8' })
  if (r.error) throw new Error('ffprobe not available on PATH: ' + r.error.message)
  if (r.status !== 0) throw new Error(`ffprobe failed (status ${r.status}) on ${file}: ${r.stderr}`)
  return Object.fromEntries(r.stdout.trim().split(/\r?\n/).map(line => line.split('=', 2) as [string, string]))
}

/// The distinct gaps between consecutive packets, in stream time-base units.
function packetSpacings(file: string): Set<number> {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffprobe failed (status ${r.status}) on ${file}: ${r.stderr}`)
  const pts = r.stdout.trim().split(/\r?\n/).map(line => Number(line.split(',')[0])).sort((a, b) => a - b)
  return new Set(pts.slice(1).map((t, i) => t - pts[i]!))
}

/// How long the recording stays paused: many frame intervals, so paused time
/// that reached the file would show as tens of frames over the bound below.
const PAUSE_MS = 3000

test('camera and microphone stay in sync across a pause', () => checkSound('camera'))
test('display with system sound and microphone stays in sync across a pause', () => checkSound('mixed'))

test('Linux records system sound above the meter floor without a microphone', async () => {
  test.skip(process.platform !== 'linux' || !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland',
    'needs X11 display capture')
  test.skip(!process.env.CI && spawnSync('pulseaudio', ['--version']).status !== 0,
    'install pulseaudio for the isolated loopback test')

  // A private server keeps the tone off the speakers and desktop sounds out of the recording.
  const dir = tmpDir('weftcut-pulse-')
  const socket = path.join(dir, 'native')
  const server = spawn('pulseaudio', [
    '-n', '--daemonize=no', '--use-pid-file=no', '--exit-idle-time=-1',
    '-L', 'module-null-sink sink_name=desktop',
    '-L', 'module-sine sink=desktop frequency=997',
    '-L', 'module-native-protocol-unix',
  ], { env: { ...process.env, PULSE_RUNTIME_PATH: dir, PULSE_STATE_PATH: dir }, stdio: 'inherit' })
  try {
    await once(server, 'spawn')
    await expect.poll(() => existsSync(socket)).toBe(true)
    await checkSound('system', { PULSE_SERVER: `unix:${socket}` })
  } finally {
    if (server.kill()) await once(server, 'exit')
  }
})

async function checkSound(source: 'camera' | 'mixed' | 'system', env?: Record<string, string>) {
  const camera = source === 'camera'
  const microphone = source !== 'system'
  test.skip(process.platform === 'darwin', 'macOS prompts require an interactive grant')
  test.skip(source === 'mixed' && process.platform !== 'win32', 'this test pairs Windows loopback with a simulated microphone')
  const { app, page } = await launchApp({ fakeMedia: microphone, env })
  try {
    const parentFolder = tmpDir('weftcut-recording-audio-')
    await newProject(page, { parentFolder, name: source, canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record Screen…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record Screen' })
    const system = dialog.getByRole('switch', { name: 'System audio' })
    await expect(system).not.toBeChecked()
    if (camera) {
      const device = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices())
        .find(d => d.kind === 'videoinput')!.label)
      await dialog.getByRole('radio', { name: device, exact: true }).click()
      await expect(system).toHaveCount(0)
    } else {
      await dialog.getByRole('radio').first().click()
      await system.click()
    }
    await expect.poll(() => dialog.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0)
    if (microphone) {
      await dialog.getByRole('combobox', { name: 'Microphone' }).click()
      await page.getByRole('option').nth(1).click()
      await page.waitForFunction(() => {
        const meter = document.querySelector<HTMLMeterElement>('.screen-recording-input meter')
        return meter && meter.value > meter.min
      }, undefined, { timeout: 10_000 })
    }
    await dialog.getByRole('textbox', { name: 'Name' }).fill('take')
    await dialog.getByRole('button', { name: 'Start Recording' }).click()
    const pill = page.getByTestId('status-bar-work')
    await expect(pill).toContainText(/\d+:0[1-9]/, { timeout: 20_000 })
    await pill.click()
    const row = page.locator('[data-work="screen-recording"]')
    await row.getByRole('button', { name: 'Pause recording' }).click()
    await page.waitForTimeout(PAUSE_MS)
    const paused = (await pill.innerText()).match(/\d+:\d+/)![0]
    await row.getByRole('button', { name: 'Resume recording' }).click()
    await expect(pill).not.toContainText(paused)
    await row.getByRole('button', { name: 'Stop recording' }).click()
    await expect(page.locator('.screen-recording-dot')).toBeHidden({ timeout: 30_000 })
    const file = path.join(parentFolder, source, 'Media', 'take.mp4')
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })
    expect(probe.status, probe.stderr).toBe(0)
    const [video, audio] = JSON.parse(probe.stdout).streams
    expect(video.codec_name).toBe('h264')
    expect(audio).toMatchObject({ codec_name: 'aac', channels: camera ? 1 : 2, sample_rate: '48000' })
    expect(Math.abs(Number(video.duration) - Number(audio.duration))).toBeLessThanOrEqual(1024 / Number(audio.sample_rate))
    expect(packetSpacings(file).size).toBe(1)
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-ar', '8000', '-f', 'f32le', '-'])
    expect(decoded.status).toBe(0)
    const pcm = new Float32Array(decoded.stdout.buffer, decoded.stdout.byteOffset, decoded.stdout.byteLength / 4)
    // An initial burst can mask a gain collapse later in the take.
    const tail = pcm.subarray(Math.floor(pcm.length / 2))
    const power = tail.reduce((sum, sample) => sum + sample * sample, 0) / tail.length
    expect(10 * Math.log10(power), 'recorded sound stays above the mixer floor').toBeGreaterThan(METER_FLOOR_DB)
    await expect(page.locator('.media-item', { hasText: 'take' })).toBeVisible()
  } finally {
    await app.close()
  }
}

test('a display recording lands in Media/ at exactly the chosen frame rate', async () => {
  test.skip(process.platform === 'darwin', 'macOS needs a Screen Recording grant no CI runner holds')
  test.skip(process.platform === 'linux' && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'),
    'Wayland picks the source in a system dialog the test cannot answer')
  const { app, page } = await launchApp()
  try {
    const parentFolder = tmpDir('weftcut-screen-recording-')
    await newProject(page, { parentFolder, name: 'recording', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const logsBefore = new Set((await invokeCmd<any[]>(page, 'log_list')).map(e => e.id as string))

    // How it records is an app setting; what it records is asked each time.
    await invokeCmd(page, 'app_settings_set', { patch: { screen_recording: { fps: 30, size: '720p' } } })

    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record Screen…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record Screen' })
    // Displays lead the list, so the first tile is one.
    await expect(dialog.locator('.screen-recording-source').first()).toBeVisible({ timeout: 20_000 })
    await dialog.locator('.screen-recording-source').first().click()
    // The picked source is the one previewed: its own capture, showing a picture.
    await expect.poll(() => dialog.locator('.screen-recording-preview video').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0)
    // A name the file system refuses in part: the file keeps what it can.
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Login flow: take 1')
    const beforeStart = Date.now()
    await dialog.getByRole('button', { name: 'Start Recording', exact: true }).click()

    // The prompt closes at Start: the editor stays usable and the work pill holds the recording.
    await expect(dialog).toBeHidden()
    const pill = page.getByTestId('status-bar-work')
    await expect(pill.locator('.screen-recording-dot')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: 'Stop Recording', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    // The pill shows the recorded time; a second of it is in the file before the pause.
    const recordedSeconds = async (): Promise<number> => {
      const time = /(\d+):(\d\d)/.exec(await pill.innerText())
      return time ? Number(time[1]) * 60 + Number(time[2]) : -1
    }
    await expect.poll(recordedSeconds, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await pill.click()
    const recordingRow = page.locator('[data-work="screen-recording"]')
    await recordingRow.getByRole('button', { name: 'Pause recording' }).click()
    // Paused: the light stands still and the row offers Resume.
    await expect(recordingRow.getByRole('button', { name: 'Resume recording' })).toBeVisible()
    await expect(pill.locator('.screen-recording-dot')).toHaveAttribute('data-state', 'paused')
    const pausedAt = await recordedSeconds()
    const pausedFrom = Date.now()
    await page.waitForTimeout(PAUSE_MS)
    const pausedFor = Date.now() - pausedFrom
    // The recorded time stood still through the pause.
    expect(await recordedSeconds()).toBe(pausedAt)
    await recordingRow.getByRole('button', { name: 'Resume recording' }).click()
    await expect(pill.locator('.screen-recording-dot')).toHaveAttribute('data-state', 'recording')
    // It runs again: pictures after the pause are in the file too.
    await expect.poll(recordedSeconds, { timeout: 15_000 }).toBeGreaterThan(pausedAt)
    await recordingRow.getByRole('button', { name: 'Stop recording' }).click()
    const afterStop = Date.now()
    await expect(page.locator('.screen-recording-dot')).toBeHidden({ timeout: 30_000 })

    const row = (await invokeCmd<any[]>(page, 'log_list'))
      .find(e => !logsBefore.has(e.id) && String(e.i18n_key ?? '').startsWith('log.screen_recording_'))
    expect(row?.i18n_key, 'the recording reports its outcome in the status log').toMatch(/^log\.screen_recording_done/)
    const stats = row.i18n_args as { name: string; frames: number; fps: number; encoder: string; stopped_by: string }
    expect(stats.stopped_by, 'the row names what stopped the recording').toBe('work-pill')
    console.log('[e2e] screen recording:', JSON.stringify(row.i18n_args))

    const mediaDir = path.join(parentFolder, 'recording', 'Media')
    const file = path.join(mediaDir, stats.name)
    expect(stats.name, 'the file carries the name typed in the prompt, made portable').toBe('Login flow_ take 1.mp4')
    expect(existsSync(file), 'the file is in the project Media/ folder').toBe(true)
    expect(readdirSync(mediaDir), 'nothing but the finished file is left there').toEqual([stats.name])

    const stream = probeVideoStream(file, 'codec_name,height,r_frame_rate,avg_frame_rate,nb_frames')
    expect(stream.codec_name).toBe('h264')
    expect(Number(stream.height), 'the size setting caps the height').toBeLessThanOrEqual(720)
    expect(stream.r_frame_rate, 'the rate the import reads').toBe('30/1')
    expect(stream.avg_frame_rate, 'the same rate on average: no frame is missing or doubled').toBe('30/1')
    expect(Number(stream.nb_frames), 'every frame the recorder counted is in the file').toBe(stats.frames)
    expect(packetSpacings(file).size, 'one spacing between packets, across the pause too').toBe(1)
    // The file cannot hold more time than passed outside the pause.
    expect(stats.frames / 30, 'the paused time is not in the file')
      .toBeLessThanOrEqual((afterStop - beforeStart - pausedFor) / 1000 + 1 / 30)

    await expect(page.locator('.media-item', { hasText: 'Login flow_ take 1' }), 'the pool shows it').toBeVisible()
  } finally {
    await app.close()
  }
})

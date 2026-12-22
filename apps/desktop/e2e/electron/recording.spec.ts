// Recording closed loop on a real display capture: File → Record… → Start
// closes the prompt, the work pill pauses, resumes and stops the recording,
// and a constant-frame-rate MP4 without the paused time lands in the project's
// Media/ folder and in the media pool (ADR 0194); with Video off the microphone
// alone makes an MP3 the same way.
import { test, expect, type Page } from '@playwright/test'
import { launchApp, newProject, invokeCmd, tmpDir, importAndPlaceMedia } from './helpers/driver'
import { METER_FLOOR_DB } from '../../src/renderer/panels/useMasterMeterDisplay'
import { RECORDING_SAMPLE_RATE } from '../../src/shared/recording'
import enUS from '../../src/renderer/i18n/locales/en-US'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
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

/// The display's sound: a half-scale sine on each side, at different
/// frequencies, so a lost side, a downmix or a lowered level each show.
const LEFT_HZ = 440
const RIGHT_HZ = 660
const SOURCE_DB = 20 * Math.log10(0.5)
/// The microphone's tone.
const MIC_HZ = 1000
/// Played only while paused.
const PAUSE_HZ = 5000
/// Half the 6 dB a mix that splits its inputs' gain would cost.
const LEVEL_DB = 3
/// A side holds the other side's tone at least this far below its own.
const SEPARATION_DB = 20

/// A 16-bit WAV of `channels` at the recording rate, in a fresh folder.
function writeWav(channels: Float32Array[]): string {
  const rate = RECORDING_SAMPLE_RATE, count = channels.length, frames = channels[0]!.length
  const data = Buffer.alloc(frames * count * 2)
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < count; c++) data.writeInt16LE(Math.round(32767 * channels[c]![i]!), (i * count + c) * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(count, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * count * 2, 28); header.writeUInt16LE(count * 2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  const file = path.join(tmpDir('weftcut-wav-'), 'sound.wav')
  writeFileSync(file, Buffer.concat([header, data]))
  return file
}

/// `seconds` of a sine at `hz` and `amplitude`, silent outside [from, to).
function sine(seconds: number, hz: number, amplitude: number, on: (t: number) => boolean = () => true): Float32Array {
  const rate = RECORDING_SAMPLE_RATE
  return Float32Array.from({ length: seconds * rate }, (_, i) => on(i / rate) ? amplitude * Math.sin(2 * Math.PI * hz * i / rate) : 0)
}

/// Bursts of `MIC_HZ`, on and off like speech: the capture's noise suppression
/// removes a steady tone. Whole seconds, so a loop of it joins cleanly.
const micBursts = (): Float32Array => sine(2, MIC_HZ, 0.25, t => t % 0.5 < 0.2)

/// The recording's sound, one array per channel.
function decodeSound(file: string, channels: number): Float32Array[] {
  const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-ar', String(RECORDING_SAMPLE_RATE), '-f', 'f32le', '-'],
    { maxBuffer: 1 << 30 })
  expect(decoded.status, String(decoded.stderr)).toBe(0)
  const all = new Float32Array(decoded.stdout.buffer, decoded.stdout.byteOffset, decoded.stdout.byteLength / 4)
  return Array.from({ length: channels }, (_, c) => all.filter((_, i) => i % channels === c))
}

/// The level of `hz` in `x`, in dB relative to a full-scale sine.
function toneDb(x: Float32Array, hz: number): number {
  const w = 2 * Math.PI * hz / RECORDING_SAMPLE_RATE, k = 2 * Math.cos(w)
  let a = 0, b = 0
  for (const v of x) [a, b] = [v + k * a - b, a]
  const power = a * a + b * b - k * a * b
  return 10 * Math.log10(Math.max(power, 1e-30) / (x.length * x.length / 4))
}

/// The level of `hz` in `x` averaged over 100 ms windows, each a whole number
/// of cycles of every tone here: a pause join shifts a tone's phase, which a
/// single transform across it would count as lost level.
function levelDb(x: Float32Array, hz: number): number {
  const size = RECORDING_SAMPLE_RATE / 10
  let power = 0, windows = 0
  for (let at = 0; at + size <= x.length; at += size, windows++) power += 10 ** (toneDb(x.subarray(at, at + size), hz) / 10)
  return 10 * Math.log10(power / windows)
}

/// Whole seconds from the middle of the take: an integer frequency then fills
/// its bin exactly, and the take's edges are left out.
function middle(x: Float32Array): Float32Array {
  const rate = RECORDING_SAMPLE_RATE
  const length = Math.floor((x.length - rate / 5) / rate) * rate
  return x.subarray(rate / 10, rate / 10 + length)
}

/// Where `hz` drops 3 dB under its usual level in `x`, as runs of 20 ms windows
/// 10 ms apart, so any 10 ms of lost sound fills half a window. The take's
/// first and last 100 ms are left out.
function dropouts(x: Float32Array, hz: number): number[] {
  const rate = RECORDING_SAMPLE_RATE, hop = rate / 100
  const levels: number[] = []
  for (let at = rate / 10; at + 2 * hop <= x.length - rate / 10; at += hop) levels.push(toneDb(x.subarray(at, at + 2 * hop), hz))
  const usual = [...levels].sort((p, q) => p - q)[levels.length >> 1]!
  const runs: number[] = []
  levels.forEach((db, i) => { if (db < usual - 3 && !(levels[i - 1]! < usual - 3)) runs.push(0.1 + i / 100) })
  return runs
}

/// Where `x` falls silent for 2 ms or more, in seconds: sound the recording
/// filled in because it had not arrived. AAC smears the edges of a gap, so
/// shorter ones are not told apart. The take's first 100 ms are left out, and
/// so is what the decoder gives past `endS`, the padding of AAC's last frame.
function silences(x: Float32Array, endS: number): number[] {
  const rate = RECORDING_SAMPLE_RATE, least = rate / 500, end = Math.min(x.length, Math.round(endS * rate))
  const runs: number[] = []
  let quiet = 0
  for (let i = rate / 10; i <= end; i++) {
    if (i < end && Math.abs(x[i]!) < 1e-6) quiet++
    else {
      if (quiet >= least) runs.push((i - quiet) / rate)
      quiet = 0
    }
  }
  return runs
}

/// Pauses the recording, runs `paused` while it is paused, resumes, and stops.
async function pauseAndStop(page: Page, paused: () => Promise<void>): Promise<void> {
  const pill = page.getByTestId('status-bar-work')
  await expect(pill).toContainText(/\d+:0[1-9]/, { timeout: 20_000 })
  await pill.click()
  const row = page.locator('[data-work="recording"]')
  await row.getByRole('button', { name: 'Pause recording' }).click()
  await expect(pill.locator('.recording-dot')).toHaveAttribute('data-state', 'paused')
  await paused()
  const time = (await pill.innerText()).match(/\d+:\d+/)![0]
  await row.getByRole('button', { name: 'Resume recording' }).click()
  await expect(pill).not.toContainText(time)
  await row.getByRole('button', { name: 'Stop recording' }).click()
  await expect(page.locator('.recording-dot')).toBeHidden({ timeout: 30_000 })
}

/// Opens the prompt, picks the source and the microphone whose label matches, and starts.
async function startTake(page: Page, source: 'camera' | 'display', microphone: RegExp | null): Promise<void> {
  await page.getByRole('menuitem', { name: 'File', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Record' })
  const system = dialog.getByRole('switch', { name: 'System audio' })
  if (source === 'camera') {
    const device = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices())
      .find(d => d.kind === 'videoinput')!.label)
    const camera = dialog.getByRole('radio', { name: device, exact: true })
    // Windows' privacy setting can deny camera access, as it does on CI runners;
    // the prompt then lists no camera and says so.
    const denied = dialog.getByText(enUS.recording.camera_denied)
    await expect(camera.or(denied)).toBeVisible({ timeout: 15_000 })
    test.skip(await denied.isVisible(), 'camera access is denied in the system settings')
    await camera.click()
    // System audio comes only with a display or window capture: a camera has no switch for it.
    await expect(system).toHaveCount(0)
  } else {
    // The prompt picks a display first; the switch shows for it. Cameras can
    // still be joining the list, so no radio is clicked by position.
    await expect(system).not.toBeChecked()
    await system.click()
  }
  await expect.poll(() => dialog.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0)
  if (microphone) {
    await dialog.getByRole('switch', { name: 'Microphone' }).click()
    await dialog.getByRole('combobox', { name: 'Microphone device' }).click()
    await page.getByRole('option', { name: microphone }).first().click()
    await expect.poll(async () => {
      const meter = dialog.getByRole('meter', { name: 'Microphone level' })
      const now = Number(await meter.getAttribute('aria-valuenow'))
      const min = Number(await meter.getAttribute('aria-valuemin'))
      return now > min
    }, { timeout: 10_000 }).toBe(true)
  }
  await dialog.getByRole('textbox', { name: 'Name' }).fill('take')
  await dialog.getByRole('button', { name: 'Start Recording' }).click()
}

/// The file's streams: H.264 at one packet spacing, and sound as long as the picture.
/// Checks the file's streams; returns the take's length in seconds.
function checkStreams(file: string, channels: 1 | 2): number {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })
  expect(probe.status, probe.stderr).toBe(0)
  const [video, audio] = JSON.parse(probe.stdout).streams
  expect(video.codec_name).toBe('h264')
  expect(audio).toMatchObject({ codec_name: 'aac', channels, sample_rate: String(RECORDING_SAMPLE_RATE) })
  expect(Math.abs(Number(video.duration) - Number(audio.duration))).toBeLessThanOrEqual(1024 / RECORDING_SAMPLE_RATE)
  expect(packetSpacings(file).size).toBe(1)
  return Number(video.duration)
}

test('a camera recording keeps the microphone in mono across a pause', async () => {
  test.skip(process.platform === 'darwin', 'macOS prompts require an interactive grant')
  const { app, page } = await launchApp({ fakeMedia: { audioFile: writeWav([micBursts()]) } })
  try {
    const parentFolder = tmpDir('weftcut-recording-audio-')
    await newProject(page, { parentFolder, name: 'camera', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await startTake(page, 'camera', /fake/i)
    await pauseAndStop(page, () => page.waitForTimeout(PAUSE_MS))
    const file = path.join(parentFolder, 'camera', 'Media', 'take.mp4')
    checkStreams(file, 1)
    const [mono] = decodeSound(file, 1)
    expect(toneDb(middle(mono!), MIC_HZ), 'the microphone is in the file').toBeGreaterThan(METER_FLOOR_DB)
    await expect(page.locator('.media-item', { hasText: 'take' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('Video off records the microphone alone as an MP3, without the pause', async () => {
  test.skip(process.platform === 'darwin', 'macOS prompts require an interactive grant')
  const { app, page } = await launchApp({ fakeMedia: { audioFile: writeWav([micBursts()]) } })
  try {
    const parentFolder = tmpDir('weftcut-recording-voice-')
    await newProject(page, { parentFolder, name: 'voice', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record' })
    await dialog.getByRole('switch', { name: enUS.recording.video, exact: true }).click()
    await expect(dialog.getByRole('switch', { name: enUS.recording.video, exact: true })).not.toBeChecked()
    const denied = dialog.getByText(enUS.recording.mic_denied)
    const meter = dialog.getByRole('meter', { name: 'Microphone level' })
    await expect(meter.or(denied)).toBeVisible({ timeout: 15_000 })
    test.skip(await denied.isVisible(), 'microphone access is denied in the system settings')
    // The microphone is all this recording has: its switch holds on, and there is no system audio.
    await expect(dialog.getByRole('switch', { name: 'Microphone' })).toBeChecked()
    await expect(dialog.getByRole('switch', { name: 'Microphone' })).toBeDisabled()
    await expect(dialog.getByRole('switch', { name: 'System audio' })).toHaveCount(0)
    await expect(dialog.locator('video')).toHaveCount(0)
    await dialog.getByRole('textbox', { name: 'Name' }).fill('voice')
    const startedAt = Date.now()
    await dialog.getByRole('button', { name: 'Start Recording' }).click()
    await pauseAndStop(page, () => page.waitForTimeout(PAUSE_MS))
    const wallS = (Date.now() - startedAt) / 1000

    const file = path.join(parentFolder, 'voice', 'Media', 'voice.mp3')
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })
    expect(probe.status, probe.stderr).toBe(0)
    const streams = JSON.parse(probe.stdout).streams
    expect(streams, 'sound alone, no picture').toHaveLength(1)
    expect(streams[0]).toMatchObject({ codec_type: 'audio', codec_name: 'mp3', channels: 1, sample_rate: String(RECORDING_SAMPLE_RATE) })
    expect(Number(streams[0].duration), 'the paused time is not in the file').toBeLessThan(wallS - PAUSE_MS / 1000 / 2)
    const [mono] = decodeSound(file, 1)
    expect(toneDb(middle(mono!), MIC_HZ), 'the microphone is in the file').toBeGreaterThan(METER_FLOOR_DB)
    await expect(page.locator('.media-item', { hasText: 'voice' })).toBeVisible()
    expect(readdirSync(path.join(parentFolder, 'voice', 'Media'))).toEqual(['voice.mp3'])
  } finally {
    await app.close()
  }
})

test('Place on timeline puts the take on a new track at the typed time, and one undo takes it off again', async () => {
  test.skip(process.platform === 'darwin', 'macOS prompts require an interactive grant')
  const { app, page } = await launchApp({ fakeMedia: { audioFile: writeWav([micBursts()]) } })
  try {
    const parentFolder = tmpDir('weftcut-recording-placed-')
    await newProject(page, { parentFolder, name: 'placed', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    type Summary = { root_id: string; media: Array<{ id: string; label: string }>; compositions: Record<string, { tracks: Array<{ id: string; layers: Array<{ kind: string; t_start_us: number; params: { media_id?: string } }> }> }> }
    const summary = () => invokeCmd<Summary>(page, 'project_summary')
    const tracksOf = (s: Summary) => s.compositions[s.root_id]!.tracks
    const before = tracksOf(await summary()).map(t => t.id)
    const logsBefore = new Set((await invokeCmd<any[]>(page, 'log_list')).map(e => e.id as string))

    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record' })
    await dialog.getByRole('switch', { name: enUS.recording.video, exact: true }).click()
    const denied = dialog.getByText(enUS.recording.mic_denied)
    const meter = dialog.getByRole('meter', { name: 'Microphone level' })
    await expect(meter.or(denied)).toBeVisible({ timeout: 15_000 })
    test.skip(await denied.isVisible(), 'microphone access is denied in the system settings')
    await expect(dialog.getByRole('switch', { name: enUS.recording.place_on_timeline })).not.toBeChecked()
    await dialog.getByRole('switch', { name: enUS.recording.place_on_timeline }).click()
    const start = dialog.getByRole('group', { name: enUS.recording.start_time })
    await start.getByRole('textbox', { name: 'seconds' }).fill('04')
    await start.getByRole('textbox', { name: 'seconds' }).press('Enter')
    await dialog.getByRole('textbox', { name: 'Name' }).fill('voice')
    await dialog.getByRole('button', { name: 'Start Recording' }).click()

    // While it runs the timeline shows it, and the project holds nothing new.
    await expect(page.getByTestId('recording-placeholder')).toBeVisible({ timeout: 20_000 })
    expect(tracksOf(await summary()).map(t => t.id), 'nothing is committed while recording').toEqual(before)
    const pill = page.getByTestId('status-bar-work')
    await expect(pill).toContainText(/\d+:0[1-9]/, { timeout: 20_000 })
    await pill.click()
    await page.locator('[data-work="recording"]').getByRole('button', { name: 'Stop recording' }).click()
    // The placeholder's header carries a recording dot too: it goes once the take is placed.
    await expect(page.getByTestId('recording-placeholder')).toHaveCount(0, { timeout: 30_000 })
    await expect(page.getByTestId('status-bar-work').locator('.recording-dot')).toHaveCount(0)

    const placed = await summary()
    const media = placed.media.find(m => m.label.startsWith('voice'))
    expect(media, 'the take is in the media pool').toBeDefined()
    const tracks = tracksOf(placed)
    expect(tracks.slice(0, -1).map(t => t.id), 'the existing tracks are untouched').toEqual(before)
    const top = tracks.at(-1)!
    expect(before).not.toContain(top.id)
    expect(top.layers.map(l => [l.kind, l.t_start_us, l.params.media_id]), 'one clip on a new top track at the typed time')
      .toEqual([['Audio', 4_000_000, media!.id]])
    const row = (await invokeCmd<any[]>(page, 'log_list')).find(e => !logsBefore.has(e.id) && String(e.i18n_key).startsWith('log.recording_'))
    expect(row).toMatchObject({ i18n_key: 'log.recording_done_placed', i18n_args: { composition: 'Timeline', timecode: '00:00:04:00' } })

    await invokeCmd(page, 'project_undo', {})
    const undone = await summary()
    expect(tracksOf(undone).map(t => t.id), 'one undo takes the clip and its track').toEqual(before)
    expect(undone.media.map(m => m.id), 'the file stays in the media pool').toContain(media!.id)
  } finally {
    await app.close()
  }
})

/// When the timeline sounds a click, in seconds: at irregular gaps over half
/// a second apart, so a voice placed off by less than that still matches its
/// own click.
const CLICKS_S = [2.3, 2.9, 3.7, 4.3, 5.1, 5.8, 6.4, 7.2, 7.9, 8.6]
const CLICK_HZ = 1000

/// Where bursts of `CLICK_HZ` start in `x`, in seconds: the first 5 ms step
/// of each run 20 dB over the take's quietest steps, after 200 ms below it.
function clickOnsets(x: Float32Array): number[] {
  const rate = RECORDING_SAMPLE_RATE, hop = rate / 200, size = rate / 100
  const levels: number[] = []
  for (let at = 0; at + size <= x.length; at += hop) levels.push(toneDb(x.subarray(at, at + size), CLICK_HZ))
  const floor = [...levels].sort((p, q) => p - q)[levels.length >> 2]!
  const onsets: number[] = []
  let quiet = 0
  levels.forEach((db, i) => {
    if (db > floor + 20) { if (quiet >= 40) onsets.push((i * hop + size / 2) / rate); quiet = 0 } else quiet++
  })
  return onsets
}

test('a voice recorded against the playing timeline lands where it heard the timeline', async () => {
  test.skip(process.platform !== 'linux', 'needs a private PulseAudio server that loops the app\'s sound into a microphone')
  test.skip(!process.env.CI && spawnSync('pulseaudio', ['--version']).status !== 0, 'install pulseaudio for the isolated loopback test')

  // The microphone hears the app's own output with no device in between: what
  // it records is what the timeline played, as a voice reading along would.
  const dir = tmpDir('weftcut-pulse-')
  const script = path.join(dir, 'server.pa')
  writeFileSync(script, [
    'load-module module-null-sink sink_name=desktop',
    'load-module module-remap-source source_name=microphone master=desktop.monitor channels=1 source_properties=device.description=TestMic',
    'load-module module-native-protocol-unix',
    'set-default-sink desktop',
  ].join('\n') + '\n')
  const server = spawn('pulseaudio', ['-n', '-F', script, '--daemonize=no', '--use-pid-file=no', '--exit-idle-time=-1'],
    { env: { ...process.env, PULSE_RUNTIME_PATH: dir, PULSE_STATE_PATH: dir }, stdio: 'inherit' })
  await once(server, 'spawn')
  await expect.poll(() => existsSync(path.join(dir, 'native'))).toBe(true)
  const { app, page } = await launchApp({ env: { PULSE_SERVER: `unix:${path.join(dir, 'native')}` } })
  try {
    const parentFolder = tmpDir('weftcut-recording-aligned-')
    await newProject(page, { parentFolder, name: 'aligned', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const track = sine(10, CLICK_HZ, 0.5, t => CLICKS_S.some(c => t >= c && t < c + 0.05))
    await importAndPlaceMedia(page, { mediaAbsPath: writeWav([track]), tStartUs: 0 })

    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record' })
    await dialog.getByRole('switch', { name: enUS.recording.video, exact: true }).click()
    await dialog.getByRole('combobox', { name: 'Microphone device' }).click()
    await page.getByRole('option', { name: /TestMic/ }).first().click()
    await dialog.getByRole('switch', { name: enUS.recording.place_on_timeline }).click()
    const start = dialog.getByRole('group', { name: enUS.recording.start_time })
    await start.getByRole('textbox', { name: 'seconds' }).fill('02')
    await start.getByRole('textbox', { name: 'seconds' }).press('Enter')
    await dialog.getByRole('switch', { name: enUS.recording.play_timeline }).click()
    await dialog.getByRole('textbox', { name: 'Name' }).fill('voice')
    await dialog.getByRole('button', { name: 'Start Recording' }).click()

    const pill = page.getByTestId('status-bar-work')
    await expect(pill).toContainText(/\d+:0[7-9]/, { timeout: 30_000 })
    await pill.click()
    await page.locator('[data-work="recording"]').getByRole('button', { name: 'Stop recording' }).click()
    await expect(page.getByTestId('recording-placeholder')).toHaveCount(0, { timeout: 30_000 })

    type Summary = { root_id: string; media: Array<{ id: string; label: string; path: string }>; compositions: Record<string, { tracks: Array<{ layers: Array<{ t_start_us: number; params: { media_id?: string; src_in_us?: number } }> }> }> }
    const s = await invokeCmd<Summary>(page, 'project_summary')
    const media = s.media.find(m => m.label.startsWith('voice'))!
    const clip = s.compositions[s.root_id]!.tracks.flatMap(t => t.layers).find(l => l.params.media_id === media.id)!
    const [voice] = decodeSound(media.path, 1)
    const heard = clickOnsets(voice!)
    // Each click as the voice put it on the timeline, against the click it heard.
    const offsetsMs = heard.map(f => {
      const at = (clip.t_start_us - (clip.params.src_in_us ?? 0)) / 1e6 + f
      const click = CLICKS_S.reduce((best, c) => Math.abs(c - at) < Math.abs(best - at) ? c : best)
      return Math.round((at - click) * 1000)
    })
    const row = (await invokeCmd<any[]>(page, 'log_list')).find(e => e.i18n_key === 'log.recording_done_placed')
    console.log(`[e2e] voice alignment: ${JSON.stringify(row?.details)}, offsets ms ${JSON.stringify(offsetsMs)}`)
    // Echo cancellation takes some clicks out: the microphone hears the very sound the app plays.
    expect(heard.length, 'the microphone recorded the timeline\'s clicks').toBeGreaterThanOrEqual(3)
    const median = [...offsetsMs].sort((p, q) => p - q)[offsetsMs.length >> 1]!
    // Within two frames of the 30 fps timeline. A wrong clock base or sign
    // moves the voice by hundreds of milliseconds; what remains here is how far
    // the virtual devices' reported latency differs from their real delay.
    expect(Math.abs(median), `voice lands ${median} ms from what it heard`).toBeLessThanOrEqual(67)
  } finally {
    await app.close()
    server.kill()
  }
})

test('Esc during the countdown cancels the recording: nothing is written or imported', async () => {
  test.skip(process.platform === 'darwin', 'macOS prompts require an interactive grant')
  const { app, page } = await launchApp({ fakeMedia: { audioFile: writeWav([micBursts()]) } })
  try {
    const parentFolder = tmpDir('weftcut-recording-countdown-')
    await newProject(page, { parentFolder, name: 'countdown', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const logsBefore = new Set((await invokeCmd<any[]>(page, 'log_list')).map(e => e.id as string))
    await invokeCmd(page, 'app_settings_set', { patch: { recording: { countdown: 5 } } })
    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record' })
    // Video off: the fake microphone is the whole capture, so nothing but the countdown waits.
    await dialog.getByRole('switch', { name: enUS.recording.video, exact: true }).click()
    const denied = dialog.getByText(enUS.recording.mic_denied)
    const meter = dialog.getByRole('meter', { name: 'Microphone level' })
    await expect(meter.or(denied)).toBeVisible({ timeout: 15_000 })
    test.skip(await denied.isVisible(), 'microphone access is denied in the system settings')
    await expect(dialog.locator('.recording-meta-bar')).toContainText(enUS.recording.summary_countdown.replace('{{seconds}}', '5'))
    await dialog.getByRole('button', { name: 'Start Recording' }).click()
    await expect(dialog).toBeHidden()

    // Armed and counting: the light is green, and Esc in the editor cancels.
    const pill = page.getByTestId('status-bar-work')
    await expect(pill.locator('.recording-dot')).toHaveAttribute('data-state', 'counting', { timeout: 20_000 })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Escape')
    await expect(page.locator('.recording-dot')).toBeHidden()

    const rows = async () => (await invokeCmd<any[]>(page, 'log_list'))
      .filter(e => !logsBefore.has(e.id) && String(e.i18n_key ?? '').startsWith('log.recording_'))
      .map(e => ({ level: e.level, i18n_key: e.i18n_key, cancelled_by: e.i18n_args?.cancelled_by }))
    await expect.poll(rows, { message: 'one info row names the cancel, and no failure is logged' })
      .toEqual([{ level: 'info', i18n_key: 'log.recording_cancelled', cancelled_by: 'escape' }])
    const mediaDir = path.join(parentFolder, 'countdown', 'Media')
    expect(existsSync(mediaDir) ? readdirSync(mediaDir) : [], 'no file reached the project').toEqual([])
    await expect(page.locator('.media-item')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

// Chromium's fake devices replace every audio input, the system loopback
// included, so this test records real ones: on Linux a private PulseAudio
// server's, on Windows the default output and no microphone (CI has none).
test('display sound keeps its sides and level, mixes with the microphone, and leaves out the pause', async () => {
  test.skip(process.platform === 'darwin', 'macOS needs a Screen Recording grant no CI runner holds')
  const linux = process.platform === 'linux'
  test.skip(linux && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'), 'needs X11 display capture')
  test.skip(linux && !process.env.CI && spawnSync('pulseaudio', ['--version']).status !== 0,
    'install pulseaudio for the isolated loopback test')

  // A private server keeps the tones off the speakers and desktop sounds out
  // of the recording, and plays them itself, so no page can glitch them.
  let server: ReturnType<typeof spawn> | null = null
  let env: Record<string, string> | undefined
  if (linux) {
    const dir = tmpDir('weftcut-pulse-')
    const script = path.join(dir, 'server.pa')
    writeFileSync(script, [
      'load-module module-null-sink sink_name=desktop',
      ...([['left', 'front-left', LEFT_HZ], ['right', 'front-right', RIGHT_HZ]] as const).flatMap(([side, channel, hz]) => [
        `load-module module-remap-sink sink_name=${side} master=desktop channels=1 channel_map=mono master_channel_map=${channel} remix=no`,
        // module-sine plays a half-scale sine: SOURCE_DB.
        `load-module module-sine sink=${side} frequency=${hz}`,
      ]),
      // The microphone hears what the page plays to MicSink.
      'load-module module-null-sink sink_name=micsink sink_properties=device.description=MicSink',
      'load-module module-remap-source source_name=microphone master=micsink.monitor channels=1 source_properties=device.description=TestMic',
      'load-module module-native-protocol-unix',
      // Display capture records the default output's monitor.
      'set-default-sink desktop',
    ].join('\n') + '\n')
    server = spawn('pulseaudio', ['-n', '-F', script, '--daemonize=no', '--use-pid-file=no', '--exit-idle-time=-1'],
      { env: { ...process.env, PULSE_RUNTIME_PATH: dir, PULSE_STATE_PATH: dir }, stdio: 'inherit' })
    await once(server, 'spawn')
    await expect.poll(() => existsSync(path.join(dir, 'native'))).toBe(true)
    env = { PULSE_SERVER: `unix:${path.join(dir, 'native')}` }
  }
  // LANDMINE — Windows system sound capture leaves out the recording app's own
  // output, so the tones play from another process there.
  const play = (wav: string, loop: boolean) => spawn('powershell.exe', ['-NoProfile', '-Command',
    `(New-Object Media.SoundPlayer '${wav}').${loop ? 'PlayLooping(); Start-Sleep 3600' : 'PlaySync()'}`], { stdio: 'ignore' })
  const tones = linux ? null : play(writeWav([sine(10, LEFT_HZ, 0.5), sine(10, RIGHT_HZ, 0.5)]), true)
  const { app, page } = await launchApp({ env })
  try {
    if (linux) {
      await page.evaluate(async (bursts) => {
        const sink = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'audiooutput' && d.label === 'MicSink')!
        const ctx = new AudioContext({ sinkId: sink.deviceId, sampleRate: 48000 } as AudioContextOptions)
        const buffer = ctx.createBuffer(1, bursts.length, 48000)
        buffer.copyToChannel(Float32Array.from(bursts), 0)
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.loop = true
        source.connect(ctx.destination)
        source.start()
        await ctx.resume()
      }, [...micBursts()])
    } else {
      test.skip(!(await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).some(d => d.kind === 'audiooutput'))),
        'no audio output to record')
    }
    const parentFolder = tmpDir('weftcut-recording-audio-')
    await newProject(page, { parentFolder, name: 'display', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    await startTake(page, 'display', linux ? /TestMic/ : null)
    await pauseAndStop(page, async () => {
      // A tone played only inside the pause, half a second clear of each edge.
      if (linux) {
        const endsAt = await page.evaluate(async (hz) => {
          const ctx = new AudioContext()
          await ctx.resume()
          const tone = ctx.createOscillator()
          tone.frequency.value = hz
          tone.connect(ctx.destination)
          tone.start(ctx.currentTime + 0.5)
          tone.stop(ctx.currentTime + 1.5)
          ;(window as unknown as { pauseTone: AudioContext }).pauseTone = ctx
          return ctx.currentTime + 1.5
        }, PAUSE_HZ)
        await page.waitForTimeout(PAUSE_MS)
        expect(await page.evaluate(() => (window as unknown as { pauseTone: AudioContext }).pauseTone.getOutputTimestamp().contextTime),
          'the pause tone has finished playing').toBeGreaterThan(endsAt)
      } else {
        const marker = play(writeWav([sine(2, PAUSE_HZ, 0.5, t => t >= 0.5 && t < 1.5)]), false)
        await page.waitForTimeout(PAUSE_MS)
        // PlaySync returns once the sound has played.
        if (marker.exitCode === null) await once(marker, 'exit')
        expect(marker.exitCode, 'the pause tone has finished playing').toBe(0)
      }
    })
    const file = path.join(parentFolder, 'display', 'Media', 'take.mp4')
    const length = checkStreams(file, 2)
    const [left, right] = decodeSound(file, 2) as [Float32Array, Float32Array]
    for (const [name, own, hz, otherHz] of [['left', left, LEFT_HZ, RIGHT_HZ], ['right', right, RIGHT_HZ, LEFT_HZ]] as const) {
      const take = middle(own)
      expect(Math.abs(levelDb(take, hz) - SOURCE_DB), `the ${name} side keeps the display's level`).toBeLessThan(LEVEL_DB)
      expect(toneDb(take, otherHz), `the ${name} side holds none of the other side`).toBeLessThan(SOURCE_DB - SEPARATION_DB)
      expect(toneDb(take, PAUSE_HZ), `the ${name} side holds nothing played while paused`).toBeLessThan(METER_FLOOR_DB)
      if (linux) {
        expect(toneDb(take, MIC_HZ), `the microphone is on the ${name} side`).toBeGreaterThan(METER_FLOOR_DB)
        expect(dropouts(own, hz).length, `the ${name} side breaks at most where the pause joins`).toBeLessThanOrEqual(1)
        expect(silences(own, length), `the ${name} side has no gap at the pause or the end`).toEqual([])
      }
    }
    if (linux) {
      expect(Math.abs(toneDb(middle(left), MIC_HZ) - toneDb(middle(right), MIC_HZ)), 'the microphone is on both sides alike')
        .toBeLessThan(1)
    }
    await expect(page.locator('.media-item', { hasText: 'take' })).toBeVisible()
  } finally {
    await app.close()
    for (const child of [server, tones]) if (child?.kill()) await once(child, 'exit')
  }
})

test('a display recording lands in Media/ at exactly the chosen frame rate', async () => {
  test.skip(process.platform === 'darwin', 'macOS needs a Screen Recording grant no CI runner holds')
  test.skip(process.platform === 'linux' && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'),
    'Wayland picks the source in a system dialog the test cannot answer')
  const { app, page } = await launchApp()
  try {
    const parentFolder = tmpDir('weftcut-recording-')
    await newProject(page, { parentFolder, name: 'recording', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const logsBefore = new Set((await invokeCmd<any[]>(page, 'log_list')).map(e => e.id as string))

    // How it records is an app setting; what it records is asked each time.
    await invokeCmd(page, 'app_settings_set', { patch: { recording: { fps: 30, size: '720p' } } })

    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Record…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Record' })
    // Displays lead the list, so the first tile is one.
    await expect(dialog.locator('.recording-source').first()).toBeVisible({ timeout: 20_000 })
    await dialog.locator('.recording-source').first().click()
    // The picked source is the one previewed: its own capture, showing a picture.
    await expect.poll(() => dialog.locator('.recording-preview video').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0)
    // A name the file system refuses in part: the file keeps what it can.
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Login flow: take 1')
    const beforeStart = Date.now()
    await dialog.getByRole('button', { name: 'Start Recording', exact: true }).click()

    // The prompt closes at Start: the editor stays usable and the work pill holds the recording.
    await expect(dialog).toBeHidden()
    const pill = page.getByTestId('status-bar-work')
    await expect(pill.locator('.recording-dot')).toBeVisible({ timeout: 20_000 })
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
    const recordingRow = page.locator('[data-work="recording"]')
    await recordingRow.getByRole('button', { name: 'Pause recording' }).click()
    // Paused: the light stands still and the row offers Resume.
    await expect(recordingRow.getByRole('button', { name: 'Resume recording' })).toBeVisible()
    await expect(pill.locator('.recording-dot')).toHaveAttribute('data-state', 'paused')
    const pausedAt = await recordedSeconds()
    const pausedFrom = Date.now()
    await page.waitForTimeout(PAUSE_MS)
    const pausedFor = Date.now() - pausedFrom
    // The recorded time stood still through the pause.
    expect(await recordedSeconds()).toBe(pausedAt)
    await recordingRow.getByRole('button', { name: 'Resume recording' }).click()
    await expect(pill.locator('.recording-dot')).toHaveAttribute('data-state', 'recording')
    // It runs again: pictures after the pause are in the file too.
    await expect.poll(recordedSeconds, { timeout: 15_000 }).toBeGreaterThan(pausedAt)
    await recordingRow.getByRole('button', { name: 'Stop recording' }).click()
    const afterStop = Date.now()
    await expect(page.locator('.recording-dot')).toBeHidden({ timeout: 30_000 })

    const row = (await invokeCmd<any[]>(page, 'log_list'))
      .find(e => !logsBefore.has(e.id) && String(e.i18n_key ?? '').startsWith('log.recording_'))
    expect(row?.i18n_key, 'the recording reports its outcome in the status log').toMatch(/^log\.recording_done/)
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

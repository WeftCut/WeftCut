import type { Launch, Outputs } from '../worker'
import { maxSoftwareThreads } from '../wire/model'
import { posix, win32 } from 'node:path'
import { probeDefaults } from '../../decodeProbeProcess'
import { MIB, PERFORMANCE_FIELDS } from '../../../shared/performance-settings'
import { resourceAllocation } from '../../../shared/resource-policy'

const e2e = process.env.WEFTCUT_E2E_BUILD === '1'
const e2eViewer = e2e
  && (process.env.WEFTCUT_NATIVE_VIDEO === 'viewer' || process.env.WEFTCUT_NATIVE_VIDEO === 'copy')

// policy.test.ts checks the software ceiling against weftcut_media.
// A scene never runs more owner threads than it may have live decoders.
export const threadLimits = {
  softwareThreads: { variable: 'WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS', max: maxSoftwareThreads },
  decoderThreads: { variable: 'WEFTCUT_E2E_VIDEO_DECODER_THREADS', max: PERFORMANCE_FIELDS.preview_gpu_sessions.max },
}

export function threadCount(name: string, raw: string, max: number) {
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max)
    throw Error(`${name} must be an integer from 1 to ${max}`)
  return Number(raw)
}

function threadOverride(enabled: boolean, { variable, max }: { variable: string, max: number }) {
  const raw = enabled ? process.env[variable] : undefined
  return raw === undefined ? undefined : threadCount(variable, raw, max)
}

export const pictureVariables = {
  pictureLead: 'WEFTCUT_E2E_VIDEO_PICTURE_LEAD',
  pictureBehind: 'WEFTCUT_E2E_VIDEO_PICTURE_BEHIND',
}

export function pictureDistance(name: string, raw: string) {
  if (!/^\d+$/.test(raw) || Number(raw) > 0xffffffff) throw Error(`${name} must be a nonnegative u32`)
  return Number(raw)
}

function pictureOverride(variable: string, fallback: number) {
  const raw = e2eViewer ? process.env[variable] : undefined
  return raw === undefined ? fallback : pictureDistance(variable, raw)
}

const decoderOverride = threadOverride(e2eViewer, threadLimits.decoderThreads)
const softwareOverride = threadOverride(e2eViewer || (e2e && process.env.WEFTCUT_NATIVE_VIDEO === '1'), threadLimits.softwareThreads)

export function governorPolicy(kind: Outputs['kind']) {
  const inspecting = kind === 'inspection'
  const { task_threads } = resourceAllocation()
  return {
    // Two owners allow overlap at cuts.
    decoderThreads: decoderOverride ?? Math.max(2, task_threads),
    // During inspection Pixi still decodes the same sources for display.
    softwareThreads: softwareOverride ?? (inspecting ? 1 : task_threads),
    // Leave the live session limit (including zero) to shared textures.
    maxActiveDecoders: PERFORMANCE_FIELDS.preview_gpu_sessions.max,
    allowSpare: false,
    outputCount: inspecting ? 1 : viewer.outputCount,
  }
}

export const inspection = {
  mode: 'inspection', requireHardware: false,
  launch: {
    // Room for a multi-MiB project and an expanded clip table. Inspection
    // travels entirely in lifecycle headers, even across generation changes.
    maxHeaderBytes: BigInt(16 * MIB), maxPayloadBytes: 0n, pictures: 0, pictureBytes: 0n,
    // One second at 120 fps plus a write, two parks, two retirements and
    // three control records. Keep one progress write and one pending at 10 Hz.
    lifecycle: 128, progress: 2, progressUs: 100_000n,
    // Allow several GPU waits to drain.
    retirementMs: 30_000n,
    // Match engine cursor::SeekPolicy::default and desktop GOP learning.
    seekSeedUs: 1_000_000n, seekMinUs: 250_000n, seekMaxUs: 3_000_000n, seekHistoryWeight: 3,
  },
  // Cold loader, cold pipeline compilation, retirement plus pipe drain,
  // then a short grace after Bye or SIGTERM.
  deadlines: { handshake: 10_000n, graph: 60_000n, shutdown: 35_000n, exit: 2_000n },
  // One framed Stage plus another header's worth of controls, or three
  // seconds of 20 Hz observations plus four control records. Node also
  // holds the write crossing its stream high-water mark.
  queue: { records: 64, bytes: BigInt(32 * MIB) },
  tailBytes: 4096n, // Keep a page of loader or decoder diagnostics per child.
  policy: {
    // Inspect the requested frame. Let prediction bridge short IPC stalls
    // but expire after a second without a moving editor clock.
    pictureLead: 0, pictureBehind: 0, leadFrames: 0, observationExpiryUs: 1_000_000n,
    // Exercise successor decode. Keep speculative cuts off while Pixi owns
    // the display so a spare never takes its last decoder.
    decodeAhead: true, prepareNext: false, cutLookaheadUs: 0n,
    gpuTimeoutMs: 10_000n, // Bound a stalled readback even on software adapters.
  },
  ledgerSampleMs: 250, // Keep background job releases well within the first-picture window.
  cadenceMs: 50, // Two clock corrections per progress interval, well inside expiry.
  summaryMs: 1000, // One representative publication per second.
  proxyConcurrency: 2, // Keep a pair of proxy opens moving without flooding native IO.
  // Match the disposable Mac probe's one CPU reservation, memory and
  // parent deadline. A tardy exit keeps the reservation past the answer.
  probe: probeDefaults,
  history: 512, // Bound the E2E journal while retaining several seconds at 120 fps.
} as const

export function preferredDelivery(platform: NodeJS.Platform, mode: '1' | 'viewer' | 'copy', adapter: boolean, pool: boolean) {
  if (mode === 'copy') return 'bytes'
  if (platform === 'darwin' && mode === 'viewer') return 'shared-iosurface'
  if (platform === 'win32' && adapter && (mode === '1' || pool)) return 'shared-d3d11'
  return 'bytes'
}

export function installation(dir: string, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const binary = path.join(dir, 'native', 'target', 'release', 'weftcut-video-host' + (windows ? '.exe' : ''))
  const [key, os, subdir] = windows
    ? [Object.keys(environment).find(k => k.toUpperCase() === 'PATH') ?? 'PATH', 'win', 'bin']
    : platform === 'darwin' ? ['DYLD_FALLBACK_LIBRARY_PATH', 'mac', 'lib'] : ['LD_LIBRARY_PATH', 'linux', 'lib']
  const lib = path.join(dir, 'resources', 'ffmpeg-lgpl', os, subdir)
  const env = { ...environment, [key]: [lib, environment[key]].filter(Boolean).join(path.delimiter) }
  return { binary, env }
}

// Allow two frame intervals for production, worker-to-main delivery and
// page conversion. Benchmark the lead against late ticks on each route.
let leadFrames = 2
if (e2eViewer) {
  const lead = process.env.WEFTCUT_E2E_VIDEO_LEAD
  if (lead !== undefined) {
    if (!/^[012]$/.test(lead)) throw Error('WEFTCUT_E2E_VIDEO_LEAD must be 0, 1 or 2')
    leadFrames = Number(lead)
  }
}
// Publish the current frame and the whole lead without waiting for a return.
// A retiring generation can overlap its replacement in each of two launches.
const outputs = leadFrames + 1
const generations = 2
const pictures = outputs * generations
export const viewer = {
  // Allow one maximum-size title or several caption sheets.
  storeBytes: BigInt(64 * MIB),
  // Includes registration in progress. A failed face answers immediately.
  textDeadlineMs: 10_000,
  policy: { ...inspection.policy, leadFrames,
    pictureLead: pictureOverride(pictureVariables.pictureLead, 3),
    pictureBehind: pictureOverride(pictureVariables.pictureBehind, 1) },
  // Retain a selection (possibly a hold) alongside a full incoming horizon.
  page: {
    capacity: outputs + 1, summaryMs: inspection.summaryMs,
    limits: {
      // A long 4K GOP can take nearly three seconds to seek. Switching
      // sooner makes Pixi repeat the same walk from the keyframe.
      firstMs: 5_000,
      // A second of frozen video with audio running breaks continuity.
      stallMs: 1_000,
      // Picture trailing sound by a tenth of a second becomes perceptible.
      lagUs: 100_000,
      // Allow a transient backlog to drain before abandoning playback.
      lagWindowMs: 2_000,
    },
  },
  outputCount: outputs,
  sets: generations * 2,
  // One packed UHD frame, including portrait and equal-area compositions.
  maxPayloadBytes: 3840n * 2160n * 4n,
  // Leave space for all outstanding returns in addition to inspection's
  // observations and controls. Releases have no payload.
  queue: { ...inspection.queue, records: inspection.queue.records + pictures },
  launch(delivery: Launch['delivery']) {
    const maxPayloadBytes = delivery === 'bytes' ? this.maxPayloadBytes : 0n
    return { ...inspection.launch, storeBytes: this.storeBytes, pictures, maxPayloadBytes, pictureBytes: maxPayloadBytes * BigInt(pictures) }
  },
}

// One representative fault of every export fault kind, with the subjects it
// names, for the tests that sweep the whole set (`exportFault.test.ts`, the MCP
// error-vocabulary gate). Typed as a record over the kinds, so a new kind
// without a fixture fails to compile here.
import type { ExportFault, ExportFaultKind, FaultOf } from '../exportFault'

const MEDIA = { media_id: '0193a000-0000-7000-8000-00000000a001', label: 'interview.mov', path: '/home/u/Media/interview.mov' }
const LAYER = '0193a000-0000-7000-8000-00000000b001'
const EFFECT = '0193a000-0000-7000-8000-00000000e001'

/** Each kind's fixture, also in its variants whose options differ. */
export const EXPORT_FAULT_FIXTURES: { [K in ExportFaultKind]: FaultOf<K>[] } = {
  NoMaterial: [
    { error: 'NoMaterial', stream: 'video', range: { t_start_us: 0, t_end_us: 2_000_000 } },
    { error: 'NoMaterial', stream: 'audio', range: { t_start_us: 0, t_end_us: 2_000_000 } },
  ],
  RendererCannotDraw: [{ error: 'RendererCannotDraw', renderer: 'canvas', missing: ['effects', 'crop', 'transitions'], layer_ids: [LAYER], needs: 'WebGPU or WebGL2' }],
  RendererUnavailable: [{ error: 'RendererUnavailable', detail: 'the export renderer disconnected' }],
  EncoderUnavailable: [
    { error: 'EncoderUnavailable', engine: 'native', codec: 'h264', bit_depth: 8, option: 'encoder_engine', renderer: 'canvas', needs: 'WebGL2' },
    { error: 'EncoderUnavailable', engine: 'webcodecs', codec: 'av1', bit_depth: 8 },
    { error: 'EncoderUnavailable', engine: 'native', codec: 'hevc', bit_depth: 10, acceleration: 'auto',
      attempts: [{ adapter: 'hevc_nvenc', detail: 'exit exit status: 1: Cannot load libcuda.so.1' }, { adapter: 'libx265', detail: 'spawn failed: No such file or directory (os error 2)' }],
      detail: 'no usable FFmpeg encoder for hevc 10-bit (automatic); tried hevc_nvenc, libx265' },
  ],
  EncoderFailed: [
    { error: 'EncoderFailed', stream: 'video', encoder: { engine: 'native', name: 'h264_nvenc', hardware: true }, codec: 'h264', bit_depth: 8, width: 5120, height: 2880, stage: 'encode', frames_sent: 120, detail: 'ffmpeg exited 1' },
    { error: 'EncoderFailed', stream: null, encoder: null, codec: null, bit_depth: null, width: null, height: null, stage: 'stalled', frames_sent: null, detail: 'ffmpeg-stalled: no progress' },
    { error: 'EncoderFailed', stream: 'video', encoder: { engine: 'native', name: 'hevc_videotoolbox', hardware: true }, codec: 'hevc', bit_depth: 10, width: 3840, height: 2160, stage: 'stalled', frames_sent: 0,
      detail: 'ffmpeg stdin: ffmpeg-stalled: ffmpeg made no progress for 60 s and was stopped' },
    { error: 'EncoderFailed', stream: 'audio', encoder: { engine: 'native', name: 'libopus', hardware: false }, codec: 'opus', bit_depth: null, width: null, height: null, stage: 'encode', frames_sent: null,
      detail: 'ffmpeg exited exit status: 1. Tail:\nError while opening encoder' },
  ],
  MotifUnavailable: [
    { error: 'MotifUnavailable', motif_ids: ['gone'], motifs: [{ motif_id: 'gone', status: 'missing', diagnostic: 'Motifs/gone/ is missing' }] },
    { error: 'MotifUnavailable', motif_ids: ['held'], motifs: [{ motif_id: 'held', status: 'untrusted', diagnostic: 'not trusted on this machine' }] },
  ],
  MotifFrameFailed: [
    { error: 'MotifFrameFailed', motif_id: 'lower-third', layer_id: LAYER, t_us: 1_000_000, cause: 'timeout' },
    { error: 'MotifFrameFailed', motif_id: null, layer_id: null, t_us: null, cause: 'content', detail: '[motif:content] script threw' },
  ],
  MediaUnavailable: [
    { error: 'MediaUnavailable', media: [{ ...MEDIA, state: 'missing' }], layer_ids: [LAYER] },
    { error: 'MediaUnavailable', media: [{ ...MEDIA, state: 'changed' }], layer_ids: [LAYER] },
  ],
  MediaUnreadable: [
    { error: 'MediaUnreadable', media: [MEDIA], stage: 'proxy' },
    { error: 'MediaUnreadable', media: [{ ...MEDIA, path: null }], stage: 'conform' },
    { error: 'MediaUnreadable', media: [MEDIA], stage: 'decode', detail: 'Input has an unsupported or unrecognizable format.' },
  ],
  AudioEffectFailed: [
    { error: 'AudioEffectFailed', failures: [{ layer_id: LAYER, label: 'vo.wav', effect_id: EFFECT, effect_kind: 'audio.denoise', cause: 'bake' }] },
    { error: 'AudioEffectFailed', failures: [{ layer_id: LAYER, label: 'vo.wav', effect_id: null, effect_kind: null, cause: 'conform' }] },
  ],
  DestinationRefused: [
    { error: 'DestinationRefused', path: '/home/u/Videos/final.mp4', reason: 'name_too_long', limit_bytes: 255 },
    { error: 'DestinationRefused', path: 'C:\\Users\\u\\Videos\\final.mp4', reason: 'permission',
      detail: 'cannot write an export into C:\\Users\\u\\Videos: Access is denied. (os error 5); choose another folder' },
  ],
  DiskFull: [
    { error: 'DiskFull', path: '/home/u/Videos/final.mp4', volume: 'destination', free_bytes: 1024, estimated_bytes: 4_000_000 },
    { error: 'DiskFull', path: null, volume: 'temp', free_bytes: null },
    { error: 'DiskFull', path: '/home/u/Videos', volume: 'destination', free_bytes: 4096, detail: 'ffmpeg mux exited exit status: 1. Tail:\nNo space left on device' },
  ],
  ResourceBusy: [{ error: 'ResourceBusy', reason: 'busy', requested_mib: 414, available_mib: 372, budget_mib: 512, holders: [{ kind: 'proxy', media_id: MEDIA.media_id, mib: 256, threads: 2 }], retry_after_s: 15 }],
  ResourceBudget: [{ error: 'ResourceBudget', needed_mib: 6615, allowed_mib: 4505, setting: 'Settings › Performance › Memory target', memory_target_mib: 9450, retry_after_s: null }],
  ExportFailed: [{ error: 'ExportFailed', detail: "ENOENT: no such file or directory, open '/nowhere/missing.bin'" }],
}

export const ALL_EXPORT_FAULTS: ExportFault[] = Object.values(EXPORT_FAULT_FIXTURES).flat()

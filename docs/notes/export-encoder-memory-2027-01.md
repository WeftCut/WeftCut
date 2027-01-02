# What the export's encoder process holds, by encoder

Measurement, 2027-01-01. Question: how much memory does the ffmpeg process
that encodes an export hold, and what decides it? **Answer:** the encoder kind
and the frame size, almost nothing else. A software encoder with look-ahead
holds 0.2–0.45 KiB per pixel; the same encoder without look-ahead a third of
that; a hardware encoder's process a fifth to a tenth. Rate control and the
thread count barely move it. These figures size the encoder's share of an
export's plan (`encoder_memory_mib`, `native/src/export/encoder_registry.rs`;
[ADR 0206](../adr/0206-an-export-steps-down-before-it-is-refused.md)).

## Method

- The bundled ffmpeg of each platform (8.1.x), started the way the video sink
  starts it: raw frames on stdin, the encoder arguments the registry writes
  (`-g 60 -keyint_min 60`, the speed's preset, `-sc_threshold 0` for
  x264/x265, `-row-mt 1` for libaom), `-threads 4 -filter_threads 4`. Four
  threads is the most an export task is given. Output discarded.
- Frames came from a second ffmpeg (`testsrc2`, 30 fps) through a pipe, so the
  measured process is the encoder alone.
- Windows 11, 16 logical cores, NVIDIA GPU: peak working set of the process.
  macOS, M1 with 8 GiB: peak memory footprint (`/usr/bin/time -l`), the figure
  the app's sampler reads there.
- Each cell is one run of 2–8 s of video, long enough to fill the look-ahead.

## Windows (peak working set, MiB)

| Encoder | 720p | 1080p | 4K |
|---|---|---|---|
| libx264 fast / medium / slow | 217 / 248 / 283 | 447 / 512 / 587 | 1648 / 1916 / 2171 |
| libx264 medium, target bitrate; with peak | 248; 249 | 513; 520 | 1917; 1923 |
| libx264 medium, 1 thread | | 431 | 1587 |
| libx264 `-tune zerolatency` | | 158 | 567 |
| libx265 fast / medium / slow | 448 / 489 / 506 | 685 / 755 / 801 | 1959 / 2222 / 2355 |
| libx265 10-bit fast / medium / slow | 605 / 666 / 707 | 1005 / 1125 / 1201 | 3129 / 3546 / 3755 |
| libx265 medium, 1 thread; 10-bit | | 666; 1011 | 1928; 3129 |
| libx265 `-tune zerolatency`; 10-bit | | 417; 593 | 1223; 1879 |
| libaom-av1 cpu-used 8 / 6 / 4 | 241 / – / 293 | 459 / 458 / 566 | 1675 / 1674 / 1853 |
| libaom-av1 10-bit cpu-used 6 | 412 | 820 | 3083 |
| libaom-av1 `-lag-in-frames 0`; 10-bit | –; 176 | 184; 333 | 645; 1235 |
| prores_ks HQ | 129 | 272 | 1043 |
| dnxhd DNxHR HQ | 216 | 467 | 1606 |
| dnxhd DNxHR HQ, 1 thread | | 190 | 715 |
| h264_nvenc | | 378 | 768 |
| hevc_nvenc | | 363 | 857 |

The Windows bundle has no libsvtav1.

## macOS, M1 (peak footprint, MiB)

| Encoder | 1080p | 4K |
|---|---|---|
| h264_videotoolbox | 94 | 220 |
| hevc_videotoolbox; 10-bit | 99; 136 | 233; 435 |
| libx264 medium; `-tune zerolatency` | 454; 113 | 1588; 376 |
| libx265 medium; `-tune zerolatency` | 610; 254 | 1720; 690 |
| libsvtav1 preset 10 / 8 / 6 | 768 / 788 / 1288 | 2569 / 2639 / 4554 |
| libsvtav1 10-bit preset 8 | 1097 | 3810 |
| libsvtav1 preset 8, `lookahead=0` | 669 | 2144 |
| libsvtav1 preset 8, low delay (`pred-struct=1`) | 160 | 463 |
| libaom-av1 cpu-used 6; `-lag-in-frames 0` | 437; 132 | 1503; 368 |
| prores_ks HQ | 263 | 531 |
| dnxhd DNxHR HQ | 363 | 1384 |

VideoToolbox encodes in a system service; its memory is not in this process
and the app's sampler does not see it.

## Reading

- **Size.** Every encoder is close to a line in the pixel count: the 720p
  cells fall within 5 % of the line through 1080p and 4K, except libaom at
  cpu-used 4 and DNxHR (12–16 % under it).
- **Look-ahead is most of it.** `-tune zerolatency` (x264, x265) and
  `-lag-in-frames 0` (libaom) cut the process to 30–55 % of its default size.
  x265 keeps more than x264 because its fixed part is larger.
- **Depth.** 10-bit costs 1.5–1.9 times the 8-bit figure.
- **Speed.** Slower presets hold more (deeper look-ahead, more references):
  about 15 % per step for x264, less for x265, and a jump at SVT-AV1 preset 6.
- **Rate control.** A target bitrate, with or without a peak, measures within
  1 % of constant quality.
- **Threads.** One thread against four saves 10–17 % for x264 and x265, not
  enough to be a step of its own. DNxHR holds a frame per thread and halves.
- **Hardware.** The NVENC process holds 0.4 GiB at 1080p and 0.8 GiB at 4K,
  mostly the frames in flight on their way to the device.
- **SVT-AV1 has no usable low-memory form here.** `lookahead=0` is raised
  back by the encoder and saves 15–20 %. The low-delay structure saves 80 %
  but refuses variable bitrate, the mode a target bitrate uses, so the
  low-memory AV1 encode is libaom's.

## The estimate

`encoder_memory_mib` holds one line per encoder kind, bit depth and, where it
matters, speed: a fixed part in MiB and a number of bytes per pixel. Each line
is the one through the 1080p and 4K cells of the larger platform, plus a
tenth. Kinds with no cell take the nearest measured one: the other hardware
families take NVENC's, and 10-bit hardware takes the 8-bit line scaled by the
software encoders' 10-bit ratio.

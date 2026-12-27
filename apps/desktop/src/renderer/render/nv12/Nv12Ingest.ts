// The 8-bit NV12 ingest lane: converts NativeNv12Frames in an owned shader,
// selecting the YUV→RGB matrix from the frame's stamped colorSpace —
// Chromium's own buffer-frame conversion can't be trusted with it (why: see
// nv12Frame.ts). The pass itself is PlaneIngest's.

import type { Renderer } from "pixi.js";
import type { NativeNv12Frame } from "../decoder/nv12Frame";
import { PlaneIngest, type IngestLayout } from "../yuv/PlaneIngest";

/// The CbCr rows of `f` as the half-width RG8 texture takes them: whole pairs.
///
/// LANDMINE: the frame's CbCr rows are `width` bytes each, so an odd width
/// leaves one byte past the last pair in every row. Handed over as they are,
/// the rows a WebGL upload reads start one byte later each time and the chroma
/// shears across the picture; a WebGPU upload derives its row pitch from the
/// buffer's length and hides it. An even width is the frame's own bytes.
function chromaPairs(f: NativeNv12Frame): Uint8Array {
  const rows = f.height >> 1;
  const chroma = f.data.subarray(f.uvOffset, f.uvOffset + f.width * rows);
  if (f.width % 2 === 0) return chroma;
  const pitch = f.width - 1;
  const pairs = new Uint8Array(pitch * rows);
  for (let row = 0; row < rows; row++) {
    pairs.set(chroma.subarray(row * f.width, row * f.width + pitch), row * pitch);
  }
  return pairs;
}

/// Y as R8 at full resolution, interleaved CbCr as RG8 at half resolution.
export const NV12_LAYOUT: IngestLayout<NativeNv12Frame> = {
  planes: [
    {
      name: "uY", format: "r8unorm", subsampled: false,
      bytes: (f) => f.data.subarray(0, f.width * f.height),
    },
    {
      name: "uUV", format: "rg8unorm", subsampled: true,
      bytes: chromaPairs,
    },
  ],
  glslCodes: `vec3 yuvCodes(vec2 uv) {
  return vec3(texture(uY, uv).r, texture(uUV, uv).rg) * 255.0;
}`,
  wgslCodes: /* wgsl */ `fn yuvCodes(uv: vec2<f32>) -> vec3<f32> {
  return vec3<f32>(
    textureSample(uY, uYSampler, uv).r,
    textureSample(uUV, uUVSampler, uv).rg) * 255.0;
}`,
  limited: { yOffset: 16, yScale: 219, cScale: 224 },
  full: { yOffset: 0, yScale: 255, cScale: 255 },
  chromaZero: 128,
  target: "rgba8unorm",
};

export class Nv12Ingest extends PlaneIngest<NativeNv12Frame> {
  constructor(renderer: Renderer) {
    super(renderer, NV12_LAYOUT);
  }
}

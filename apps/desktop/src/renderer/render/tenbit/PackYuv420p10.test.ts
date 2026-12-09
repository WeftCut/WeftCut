// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { Texture, TextureSource } from "pixi.js";
import type { WebGLRenderer } from "pixi.js";
import { PackYuv420p10 } from "./PackYuv420p10";

/// A WebGL2 stand-in that records each readPixels and fills every pixel-pack
/// buffer read with a byte pattern of its offset, so a test can tell which GPU
/// bytes reached the frame.
function fakeRenderer() {
  const reads: Array<{ w: number; h: number; offset: number }> = [];
  const gl = {
    PIXEL_PACK_BUFFER: 0x88eb, STREAM_READ: 0x88e1, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: () => {},
    flush: () => {},
    isContextLost: () => false,
    readPixels: (_x: number, _y: number, w: number, h: number, _f: number, _t: number, offset: number) => {
      reads.push({ w, h, offset });
    },
    getBufferSubData: (_target: number, src: number, dst: Uint8Array, dstOffset: number, length: number) => {
      for (let i = 0; i < length; i++) dst[dstOffset + i] = (src + i) % 251;
    },
  };
  const renderer = { gl, render: vi.fn(), renderTarget: { bind: vi.fn() } } as unknown as WebGLRenderer;
  return { renderer, reads };
}

describe("PackYuv420p10", () => {
  // 1366 wide: the chroma plane is 683 samples, an odd count of the two
  // samples each RGBA8 texel carries. The frame is still exactly the
  // yuv420p10le frame ffmpeg reads for that size, every plane row its own
  // samples and none of the pass padding.
  it("packs a width that is not a multiple of 4 into a whole yuv420p10le frame", () => {
    const W = 1366, H = 768;
    const { renderer, reads } = fakeRenderer();
    const pack = new PackYuv420p10(renderer, W, H, 1);
    pack.submit(new Texture({ source: new TextureSource({ width: W, height: H }) }));
    const [frame] = pack.drain();

    // yuv420p10le: 2-byte samples, a full-size Y plane, two half-size chroma planes.
    const yRow = W * 2, cRow = (W / 2) * 2, cH = H / 2;
    expect(frame!.byteLength).toBe(yRow * H + 2 * cRow * cH);

    // Each chroma row is the first `cRow` bytes of its padded GPU row.
    const [, cb] = reads;
    const gpuRow = cb!.w * 4;
    expect(gpuRow).toBeGreaterThan(cRow);
    for (const r of [0, 1, cH - 1]) {
      const at = yRow * H + r * cRow;
      const src = cb!.offset + r * gpuRow;
      expect([...frame!.subarray(at, at + cRow)]).toEqual(
        Array.from({ length: cRow }, (_, i) => (src + i) % 251),
      );
    }
    pack.dispose();
  });
});

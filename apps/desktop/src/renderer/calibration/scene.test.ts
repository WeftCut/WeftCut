import { describe, expect, it } from 'vitest';
import { calibrationScene } from './scene';
import { PLAYBACK_CALIBRATION as protocol } from '../../shared/playback-calibration';

describe('memory-only calibration scene', () => {
  it('places the largest protocol count of independent, visible clips at the protocol rate using only the reference source', () => {
    const most = Math.max(...protocol.counts);
    const scene = calibrationScene({ path: 'reference.mp4', width: protocol.width, height: protocol.height,
      fps: protocol.fps, durationUs: protocol.durationUs, bytes: 1000, sha256: 'test' }, most);
    const comp = scene.compositions[scene.root_id]!;
    expect(comp.fps_num / comp.fps_den).toBe(protocol.fps);
    const layers = comp.tracks.flatMap(t => t.layers);
    expect(new Set(layers.map(l => l.id)).size).toBe(most);
    expect(scene.media).toHaveLength(1);
    for (const layer of layers) {
      expect(layer.enabled).toBe(true);
      expect(layer.params.kind).toBe('VideoClip');
      if (layer.params.kind !== 'VideoClip') throw new Error('Unexpected layer');
      expect(layer.params.opacity).toEqual({ mode: 'Static', value: 1 });
      expect(layer.params.scale_x).toEqual({ mode: 'Static', value: .25 });
      expect(layer.effects).toEqual([]);
    }
    expect(() => calibrationScene(scene.media[0] as never, most + 1)).toThrow('Invalid calibration count');
  });
});

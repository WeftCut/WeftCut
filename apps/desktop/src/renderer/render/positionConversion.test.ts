import { beforeAll, expect, it } from 'vitest';
import { initEval } from '../eval';
import { staticPosition, type PathPosition, type XYPosition } from '../../shared/position';
import { HOLD_EXTRAPOLATION, IN_IDENTITY, OUT_IDENTITY } from '../../shared/keyframe';
import { convertPosition, type ConversionOptions } from './positionConversion';
import { evaluatePosition } from './position';
beforeAll(initEval);
const options: ConversionOptions = { fpsNum: 30, fpsDen: 1, startFrame: 0, endFrame: 60, tolerancePx: 1, everyFrames: 1 };
function animated(): XYPosition {
    return { mode: 'XY', y: { mode: 'Static', value: 22.1234567 }, x: {
            mode: 'Keyframed', extrapolate: HOLD_EXTRAPOLATION,
            value: [0, 1].map(v => ({ id: String(v), t_us: v * 2e6, value: 10 + v * 300,
                in: { ...IN_IDENTITY, mode: 'Free' }, out: { ...OUT_IDENTITY, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } })),
        } };
}
it('converts without changing source and preserves sampled frame positions in both directions', () => {
    const source = animated(), original = structuredClone(source);
    const path = convertPosition(source, options);
    const xy = convertPosition(path.position, options);
    expect(path.position.mode).toBe('Path');
    expect(xy.position.mode).toBe('XY');
    expect(path.maxErrorPx).toBeLessThan(1e-9);
    for (let frame = 0; frame <= 60; frame++) {
        const at = Math.round(frame * 1e6 / 30);
        expect(evaluatePosition(xy.position, at).x).toBeCloseTo(evaluatePosition(source, at).x, 9);
        expect(evaluatePosition(xy.position, at).y).toBe(22.1234567);
    }
    expect(source).toEqual(original);
});
it('handles a stationary path without dividing by zero', () => {
    const result = convertPosition(staticPosition(3, 8), options);
    expect(result.maxErrorPx).toBe(0);
    expect(evaluatePosition(result.position, 1e6)).toEqual({ x: 3, y: 8 });
});
it('converts a single-node path to static XY even with animated progress', () => {
    const source: PathPosition = {
        mode: 'Path',
        path: { nodes: [{ id: 'only', point: { x: 3, y: 8 }, tangent_mode: 'Corner', segment: 'Line', in_handle: { x: 0, y: 0 }, out_handle: { x: 0, y: 0 } }] },
        progress: animated().x,
    };
    const original = structuredClone(source);
    for (const progress of [source.progress, { mode: 'Static' as const, value: 0 }]) {
        const result = convertPosition({ ...source, progress }, options);
        expect(result.position).toEqual(staticPosition(3, 8));
        expect(result.maxErrorPx).toBe(0);
        expect(result.withinTolerance).toBe(true);
        for (const at of [0, 1e6, 2e6])
            expect(evaluatePosition(result.position, at)).toEqual(evaluatePosition(source, at));
    }
    expect(source).toEqual(original);
});
it('defaults to two editable X keys and static Y, independently of the baking interval', () => {
    const path = convertPosition(animated(), options).position;
    for (const everyFrames of [1, 30]) {
        const result = convertPosition(path, { ...options, everyFrames });
        expect(result.withinTolerance).toBe(true);
        if (result.position.mode !== 'XY') throw new Error('expected XY');
        expect(result.position.x.mode).toBe('Keyframed');
        if (result.position.x.mode === 'Keyframed') expect(result.position.x.value).toHaveLength(2);
        expect(result.position.y).toEqual(animated().y);
    }
});
it('keeps explicit frame baking available separately from sparse curves', () => {
    const path = convertPosition(animated(), options).position;
    const result = convertPosition(path, { ...options, xyMode: 'bake' });
    expect(result.withinTolerance).toBe(true);
    if (result.position.mode !== 'XY') throw new Error('expected XY');
    for (const track of [result.position.x, result.position.y]) {
        if (track.mode !== 'Keyframed') throw new Error('expected baked keys');
        expect(track.value).toHaveLength(61);
    }
});
it('refuses a Hold jump instead of connecting an instantaneous teleport', () => {
    const source = animated();
    if (source.x.mode === 'Keyframed')
        source.x.value[0]!.segment = { kind: 'Hold' };
    expect(() => convertPosition(source, options)).toThrow('jump_error');
});
it('uses exact fractional-rate frame anchors and holds outside the chosen range', () => {
    const result = convertPosition(animated(), { ...options, fpsNum: 30000, fpsDen: 1001, startFrame: 10, endFrame: 20 });
    expect(evaluatePosition(result.position, 0)).toEqual(evaluatePosition(animated(), Math.round(10e6 * 1001 / 30000)));
    expect(evaluatePosition(result.position, 9e6)).toEqual(evaluatePosition(animated(), Math.round(20e6 * 1001 / 30000)));
});
it('rejects invalid ranges and oversized baking instead of truncating', () => {
    expect(() => convertPosition(animated(), { ...options, endFrame: 0 })).toThrow();
    const path = convertPosition(animated(), options).position;
    expect(() => convertPosition(path, { ...options, xyMode: 'bake', endFrame: 5000 })).toThrow('4096');
});
it('evaluates every key in a dense 4096-sample bake and switches back to a short track', () => {
    const path = convertPosition(animated(), options).position;
    const result = convertPosition(path, { ...options, xyMode: 'bake', endFrame: 4095 });
    expect(result.sampleCount).toBe(4096);
    expect(evaluatePosition(result.position, Math.round(4095e6 / 30))).toEqual({ x: 310, y: 22.1234567 });
    expect(evaluatePosition(animated(), 1000000).x).toBe(160);
});
it('fits curved XY motion with a small editable cubic path and a measured quality target', () => {
    const source = animated();
    source.y = structuredClone(source.x);
    if (source.y.mode !== 'Keyframed') throw new Error('test setup');
    source.y.value[0]!.value = 0;
    source.y.value[1]!.value = 300;
    source.y.value[0]!.segment = { kind: 'Spline' };
    source.y.value[0]!.out.y = 0;
    source.y.value[1]!.in.y = 0;
    const result = convertPosition(source, { ...options, tolerancePx: 0.5 });
    expect(result.withinTolerance).toBe(true);
    expect(result.maxErrorPx).toBeLessThanOrEqual(0.5);
    if (result.position.mode !== 'Path') throw new Error('expected path');
    expect(result.position.path.nodes.some(n => n.segment === 'Cubic')).toBe(true);
    // Small: sparser than baking the same motion on every frame.
    const perFrame = convertPosition(result.position, { ...options, tolerancePx: 0.5, xyMode: 'bake' });
    expect(result.nodeCount).toBeLessThan(perFrame.sampleCount);
    // The quality target holds on the quarter-frame grid the conversion checks.
    for (let quarter = 0; quarter <= 60 * 4; quarter++) {
        const at = Math.round(quarter * 1e6 / 120);
        const a = evaluatePosition(source, at);
        const b = evaluatePosition(result.position, at);
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThanOrEqual(0.5);
    }
    const bake = convertPosition(result.position, { ...options, tolerancePx: 0.5, everyFrames: 30 });
    expect(bake.withinTolerance).toBe(true);
    expect(bake.sampleCount).toBeLessThanOrEqual(3);
});
it('retains the order of retracing motion and PingPong extrapolation', () => {
    const source = animated();
    if (source.x.mode !== 'Keyframed') throw new Error('test setup');
    source.x.extrapolate = { before: 'Hold', after: 'PingPong' };
    const result = convertPosition(source, { ...options, endFrame: 180 });
    expect(result.withinTolerance).toBe(true);
    for (const at of [0, 1e6, 2e6, 3e6, 4e6, 5e6, 6e6]) {
        expect(evaluatePosition(result.position, at).x).toBeCloseTo(evaluatePosition(source, at).x, 5);
    }
});
it('refuses Loop jumps inside a range but accepts the original pre-wrap range', () => {
    const source = animated();
    if (source.x.mode !== 'Keyframed') throw new Error('test setup');
    source.x.extrapolate = { before: 'Loop', after: 'Loop' };
    expect(convertPosition(source, options).withinTolerance).toBe(true);
    expect(() => convertPosition(source, { ...options, endFrame: 180 })).toThrow('jump_error');
    expect(() => convertPosition(source, { ...options, startFrame: 60, endFrame: 90 })).toThrow('jump_error');
});
it('does not label an unrepresentable subframe excursion as meeting the target', () => {
    const source = animated();
    if (source.x.mode !== 'Keyframed') throw new Error('test setup');
    const prototype = source.x.value[0]!;
    source.x.value = [0, 8333, 16667, 33333].map((t_us, i) => ({ ...structuredClone(prototype), id: String(i), t_us, value: i === 1 ? 300 : 0 }));
    const result = convertPosition(source, { ...options, endFrame: 1, tolerancePx: 0.05 });
    expect(result.withinTolerance).toBe(false);
    expect(result.limit).toBe('frame_grid');
    expect(result.maxErrorPx).toBeGreaterThan(0.05);
});

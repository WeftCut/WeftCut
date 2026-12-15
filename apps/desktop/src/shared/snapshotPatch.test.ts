import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { applySnapshotPatches, diffSnapshot } from './snapshotPatch';

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const scalar = fc.oneof(fc.integer(), fc.string({ maxLength: 3 }), fc.boolean(), fc.constant(null));
// Records repeat a small alphabet of keys and ids so that two random trees
// overlap: shared keys, reordered ids and duplicate ids all come up.
const key = fc.constantFrom('a', 'b', 'c', 'd', 'id', '0', '1');
const tree = fc.letrec<{ node: unknown; identified: unknown }>(tie => ({
  node: fc.oneof({ depthSize: 'small' }, scalar, fc.array(tie('node'), { maxLength: 4 }), fc.array(tie('identified'), { maxLength: 5 }),
    fc.dictionary(key, tie('node'), { maxKeys: 4 })),
  identified: fc.record({ id: fc.constantFrom('x', 'y', 'z', 'p', 'q'), body: tie('node') }),
}));

describe('snapshot patches', () => {
  it('rebuilds any target exactly, key order included, without touching the base', () => {
    fc.assert(fc.property(tree.node, tree.node, (before, after) => {
      const rebuilt = applySnapshotPatches(deepFreeze(before), diffSnapshot(before, after));
      expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(after));
    }), { numRuns: 2000 });
  });

  it('does not enter a branch both sides share, and keeps its reference', () => {
    const keyframes = deepFreeze(Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, t_us: i })));
    let visits = 0;
    const counted = new Proxy(keyframes, { get(target, property, receiver) { visits++; return Reflect.get(target, property, receiver); } });
    const before = { layers: [{ id: 'a', t: 0, track: counted }, { id: 'b', t: 0, track: [] }] };
    const after = { layers: [{ ...before.layers[0]!, t: 5 }, before.layers[1]!] };
    const patches = diffSnapshot(before, after);
    expect(visits).toBe(0);
    expect(patches).toEqual([{ path: ['layers', 0, 't'], value: 5 }]);
    const rebuilt = applySnapshotPatches(before, patches);
    expect(rebuilt.layers[0]!.track).toBe(counted);
    expect(rebuilt.layers[1]).toBe(before.layers[1]);
    expect(rebuilt).not.toBe(before);
  });

  it('moves an id-keyed element without sending it again', () => {
    const a = { id: 'a', heavy: [1, 2, 3] }, b = { id: 'b', heavy: [4, 5, 6] }, c = { id: 'c', heavy: [] };
    const patches = diffSnapshot({ list: [a, b] }, { list: [c, b, a] });
    expect(patches).toEqual([{ path: ['list'], items: [{ value: c }, 1, 0] }]);
    const rebuilt = applySnapshotPatches({ list: [a, b] }, patches);
    expect(rebuilt.list[2]).toBe(a);
    expect(rebuilt.list[1]).toBe(b);
  });

  it('reuses rows after a shared prefix and edits the moved row at its new index', () => {
    const prefix = { id: 'p', n: 0 }, a = { id: 'a', n: 1 }, b = { id: 'b', n: 2 };
    const before = { list: [prefix, a, b] };
    const after = { list: [prefix, { ...b, n: 3 }, a] };
    const patches = diffSnapshot(before, after);
    expect(patches).toEqual([
      { path: ['list'], items: [0, 2, 1] },
      { path: ['list', 1, 'n'], value: 3 },
    ]);
    const rebuilt = applySnapshotPatches(before, patches);
    expect(rebuilt).toEqual(after);
    expect(rebuilt.list[2]).toBe(a);
    expect(b.n).toBe(2);
  });

  it('restores field order and replaces optional fields even when the field count stays the same', () => {
    const before = [{ id: 'a', label: 'A', enabled: true }, { id: 'b', label: 'B' }];
    const after = [{ id: 'a', enabled: true, label: 'A' }, { id: 'b', muted: false }];
    const rebuilt = applySnapshotPatches(before, diffSnapshot(before, after));
    expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(after));
  });

  it('preserves signed zero changes in both array items and record fields', () => {
    const before = [0, { x: 0 }];
    const after = [-0, { x: -0 }];
    expect(applySnapshotPatches(before, diffSnapshot(before, after))).toStrictEqual(after);
  });

  it('an undone removal puts the key back where it was', () => {
    const before = { a: 1, c: 3 }, after = { a: 1, b: 2, c: 3 };
    expect(Object.keys(applySnapshotPatches(before, diffSnapshot(before, after)))).toEqual(['a', 'b', 'c']);
  });

  it('no difference returns the base itself', () => {
    const base = { a: [{ id: 'x' }] };
    expect(applySnapshotPatches(base, diffSnapshot(base, structuredClone(base)))).toBe(base);
  });

  it('refuses a patch that does not fit the base rather than inventing a shape', () => {
    expect(() => applySnapshotPatches({ a: 1 }, [{ path: ['a', 'b', 'c'], value: 2 }])).toThrow(/branch/);
    expect(() => applySnapshotPatches({ a: 1 }, [{ path: ['a'], items: [0] }])).toThrow(/array/);
  });
});

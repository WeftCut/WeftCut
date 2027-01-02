import { describe, expect, it } from 'vitest';
import { DEFAULT_RESOURCE_POLICY, automaticDiskCacheMiB, exportAloneReserveMiB, patchResourcePolicy, readResourcePolicy, resolveResourcePolicy } from './resource-policy';

describe('application resource intent', () => {
  it('scales processing and memory independently on small and large machines', () => {
    const small = resolveResourcePolicy(DEFAULT_RESOURCE_POLICY, 4096, 2);
    const large = resolveResourcePolicy(DEFAULT_RESOURCE_POLICY, 65536, 32);
    expect(small.memory_mib).toBeLessThan(large.memory_mib);
    expect(small.cpu_threads).toBeLessThan(large.cpu_threads);
    const changed = resolveResourcePolicy({ ...DEFAULT_RESOURCE_POLICY, processing: 'low', memory_mib: 4096 }, 65536, 32);
    expect(changed.memory_mib).toBe(4096);
    expect(changed.cpu_threads).toBeLessThan(large.cpu_threads);
    expect(changed.cache_mib + changed.work_mib).toBeLessThan(changed.memory_mib);
  });
  it('rejects invalid edits atomically and recovers malformed disk fields', () => {
    expect(() => patchResourcePolicy(DEFAULT_RESOURCE_POLICY, { memory_mib: 2048, processing: 'turbo' })).toThrow();
    expect(() => patchResourcePolicy(DEFAULT_RESOURCE_POLICY, { cpu_threads: 999 })).toThrow();
    expect(() => patchResourcePolicy(DEFAULT_RESOURCE_POLICY, { processing: ['low'] })).toThrow();
    expect(readResourcePolicy({ memory_mib: -1, processing: 'high', disk_cache_mib: '2' })).toEqual({
      ...DEFAULT_RESOURCE_POLICY, processing: 'high',
    });
  });
  it('sizes automatic temporary cache space from the disk size within 4–64 GiB', () => {
    expect(automaticDiskCacheMiB(undefined)).toBe(4096);
    expect(automaticDiskCacheMiB(20 * 1024)).toBe(4096);
    expect(automaticDiskCacheMiB(100 * 1024)).toBe(10240);
    expect(automaticDiskCacheMiB(4 * 1024 * 1024)).toBe(65536);
    expect(resolveResourcePolicy(DEFAULT_RESOURCE_POLICY, 8192, 4, 100 * 1024).disk_cache_mib).toBe(10240);
    expect(resolveResourcePolicy({ ...DEFAULT_RESOURCE_POLICY, disk_cache_mib: 1024 }, 8192, 4, 100 * 1024).disk_cache_mib).toBe(1024);
  });
  it('treats the saved version-1 default as automatic but keeps explicit choices', () => {
    expect(readResourcePolicy({ version: 1, disk_cache_mib: 2048 }).disk_cache_mib).toBeNull();
    expect(readResourcePolicy({ version: 1, disk_cache_mib: 3072 }).disk_cache_mib).toBe(3072);
    expect(readResourcePolicy({ version: 2, disk_cache_mib: 2048 }).disk_cache_mib).toBe(2048);
    const chosen = patchResourcePolicy(readResourcePolicy({ version: 1, disk_cache_mib: 2048 }), { disk_cache_mib: 2048 });
    expect(readResourcePolicy(JSON.parse(JSON.stringify(chosen))).disk_cache_mib).toBe(2048);
    expect(patchResourcePolicy(chosen, { disk_cache_mib: null }).disk_cache_mib).toBeNull();
  });
  it('restores automatic machine defaults without accepting internal allocation fields', () => {
    expect(patchResourcePolicy({ ...DEFAULT_RESOURCE_POLICY, memory_mib: 8192 }, null)).toEqual(DEFAULT_RESOURCE_POLICY);
    expect(resolveResourcePolicy({ ...DEFAULT_RESOURCE_POLICY, memory_mib: 6144 }, 8192, 4).memory_mib).toBe(6144);
    for (const internal of [{ cache_mib: 512 }, { work_mib: 512 }]) {
      expect(() => patchResourcePolicy(DEFAULT_RESOURCE_POLICY, internal)).toThrow();
    }
  });
  it('an export alone leaves a reserve that grows with the machine between its two bounds', () => {
    const sizes = [2048, 4096, 8192, 16384, 32768, 65536, 262144];
    const reserves = sizes.map(exportAloneReserveMiB);
    expect(reserves).toEqual([...reserves].sort((a, b) => a - b));
    expect(Math.min(...reserves)).toBe(exportAloneReserveMiB(0));
    expect(Math.max(...reserves)).toBe(exportAloneReserveMiB(Number.MAX_SAFE_INTEGER));
    expect(exportAloneReserveMiB(16384)).toBe(16384 / 8);
    // Above the host-critical line's clearing level (512 MiB), so admission
    // alone does not itself make host memory critical.
    expect(exportAloneReserveMiB(0)).toBeGreaterThan(512);
    for (const total of sizes.slice(1)) expect(exportAloneReserveMiB(total)).toBeLessThan(total / 2);
  });
});

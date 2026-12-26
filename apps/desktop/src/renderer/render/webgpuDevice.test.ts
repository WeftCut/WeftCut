import { describe, expect, it } from "vitest";

import { dropCopiesOnceLost, presentedDevices, webgpuDeviceOf } from "./webgpuDevice";

describe("webgpuDeviceOf", () => {
  it("hands back the device of a WebGPU renderer", () => {
    const device = { destroy() {} } as unknown as GPUDevice;
    expect(webgpuDeviceOf({ gpu: { adapter: {}, device } })).toBe(device);
  });

  it("is null for a WebGL renderer, a renderer without a device, and no renderer", () => {
    expect(webgpuDeviceOf({ gl: {} })).toBeNull();
    expect(webgpuDeviceOf({ gpu: null })).toBeNull();
    expect(webgpuDeviceOf({ gpu: { adapter: {}, device: null } })).toBeNull();
    expect(webgpuDeviceOf(undefined)).toBeNull();
    expect(webgpuDeviceOf(null)).toBeNull();
  });
});

describe("dropCopiesOnceLost", () => {
  const fakeDevice = () => {
    let loseDevice!: () => void;
    const copies: unknown[] = [];
    const device = {
      lost: new Promise<void>((resolve) => { loseDevice = resolve; }),
      queue: { copyExternalImageToTexture: (info: { source: unknown }) => { copies.push(info.source); } },
    } as unknown as GPUDevice;
    return { device, copies, lose: async () => { loseDevice(); await device.lost; } };
  };
  const copy = (device: GPUDevice, source: string) =>
    device.queue.copyExternalImageToTexture(
      { source } as unknown as GPUCopyExternalImageSourceInfo,
      {} as GPUCopyExternalImageDestInfo,
      [1, 1],
    );

  it("passes copies through while the device lives and drops them once it is lost", async () => {
    const { device, copies, lose } = fakeDevice();
    dropCopiesOnceLost(device);
    copy(device, "live");
    await lose();
    copy(device, "lost");
    expect(copies).toEqual(["live"]);
  });

  it("guards a device once however often it is adopted", () => {
    const { device } = fakeDevice();
    dropCopiesOnceLost(device);
    const guardedCopy = device.queue.copyExternalImageToTexture;
    dropCopiesOnceLost(device);
    expect(device.queue.copyExternalImageToTexture).toBe(guardedCopy);
  });
});

describe("presentedDevices", () => {
  // The renderer surface a restore touches: Pixi installs the new device, then
  // runs `contextChange`.
  const fakeRenderer = (device: GPUDevice | null) => {
    const listeners: { contextChange(): void }[] = [];
    const renderer = {
      gpu: device ? { device } : null,
      runners: { contextChange: { add: (item: { contextChange(): void }) => { listeners.push(item); } } },
    };
    const restore = (next: GPUDevice) => {
      renderer.gpu = { device: next };
      for (const l of listeners) l.contextChange();
    };
    return { renderer, restore };
  };
  const device = (name: string) => ({ name }) as unknown as GPUDevice;

  it("lists the device the renderer started with and each one a restore installed", () => {
    const first = device("first"), second = device("second"), third = device("third");
    const { renderer, restore } = fakeRenderer(first);
    const devices = presentedDevices(renderer);
    expect(devices).toEqual([first]);
    restore(second);
    restore(third);
    expect(devices).toEqual([first, second, third]);
  });

  it("tells its owner at each restore, after the new device is listed", () => {
    const first = device("first"), second = device("second");
    const { renderer, restore } = fakeRenderer(first);
    const seen: (readonly GPUDevice[])[] = [];
    const devices = presentedDevices(renderer, () => seen.push([...devices]));
    expect(seen).toEqual([]);
    restore(second);
    expect(seen).toEqual([[first, second]]);
  });

  it("lists a device once when a restore keeps it", () => {
    const first = device("first");
    const { renderer, restore } = fakeRenderer(first);
    const devices = presentedDevices(renderer);
    restore(first);
    expect(devices).toEqual([first]);
  });

  it("is empty for a WebGL renderer and still reports its restored context", () => {
    const { renderer, restore } = fakeRenderer(null);
    let replaced = 0;
    const devices = presentedDevices(renderer, () => { replaced++; });
    restore(null as unknown as GPUDevice);
    expect(devices).toEqual([]);
    expect(replaced).toBe(1);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";

const disk = vi.hoisted(() => ({ files: new Map<string, string>() }));
const keyring = vi.hoisted(() => ({ available: true, checks: 0 }));
vi.mock("electron", () => ({
  app: { getPath: () => "/test-credentials" },
  safeStorage: {
    isEncryptionAvailable: () => { keyring.checks++; return keyring.available; },
    encryptString: (value: string) => {
      if (!keyring.available) throw new Error("Encryption is not available.");
      return Buffer.from(`encrypted:${value}`);
    },
    decryptString: (value: Buffer) => {
      if (!keyring.available) throw new Error("Decryption is not available.");
      const text = value.toString();
      if (!text.startsWith("encrypted:")) throw new Error("Invalid encrypted key");
      return text.slice(10);
    },
  },
}));
vi.mock("node:fs", () => ({ default: {
  readFileSync: (file: string) => { if (!disk.files.has(file)) throw new Error("Missing"); return disk.files.get(file); },
} }));
// The node binding of the atomic write, swapped for one over the same files that can fail a step.
// It forwards to `io`, built below: the fixture imports this module, so the factory cannot.
const io = vi.hoisted(() => ({ current: null as MemAtomicIo | null }));
vi.mock("./atomicWrite", async importOriginal => ({
  ...await importOriginal<typeof import("./atomicWrite")>(),
  nodeAtomicWriteIo: new Proxy({}, { get: (_, step) => io.current![step as keyof MemAtomicIo] }),
}));
import { loadAllKeys, onKeyringChecked, setKey } from "./keys";
import { errno, memAtomicIo, type MemAtomicIo } from "./state/__tests__/fixtures/memAtomicIo";
const target = path.join("/test-credentials", "cloud_keys.json");
io.current = memAtomicIo(disk.files);
const fail: MemAtomicIo["fail"] = (step, error) => { io.current!.fail(step, error); };
const reports: boolean[] = [];
onKeyringChecked(available => { reports.push(available); });
beforeEach(() => {
  disk.files.clear(); io.current?.modes.clear(); io.current?.heal();
  keyring.available = true; keyring.checks = 0; reports.length = 0;
});

describe("credential persistence", () => {
  it("keeps the key file readable by its owner only", () => {
    setKey("openai", "secret");
    expect(io.current!.modes.get(target)).toBe(0o600);
  });
  it("persists keys independently and clears only the requested credential", () => {
    setKey("openai", " first "); setKey("model-custom-test", "second");
    expect(loadAllKeys()).toEqual({ openai: "first", "model-custom-test": "second" });
    setKey("model-custom-test", "");
    expect(loadAllKeys()).toEqual({ openai: "first" });
  });
  it("reports a save another process blocks, preserves all previous keys and leaves no temp behind", () => {
    setKey("openai", "previous"); setKey("model-custom-test", "other");
    fail("rename", errno("EPERM"));
    expect(() => setKey("openai", "replacement")).toThrow("EPERM");
    expect([...disk.files.keys()]).toEqual([target]);
    expect(loadAllKeys()).toEqual({ openai: "previous", "model-custom-test": "other" });
  });
  it("a save that fails part-way through writing leaves the previous file whole", () => {
    setKey("openai", "previous");
    fail("write", errno("ENOSPC"));
    expect(() => setKey("openai", "replacement")).toThrow("ENOSPC");
    expect([...disk.files.keys()]).toEqual([target]);
    expect(loadAllKeys()).toEqual({ openai: "previous" });
  });
  it("still reads usable keys if removing a corrupted entry cannot be persisted", () => {
    setKey("openai", "valid");
    disk.files.set(target, JSON.stringify({ ...JSON.parse(disk.files.get(target)!), corrupt: "invalid" }));
    fail("rename", errno("EPERM"));
    expect(loadAllKeys()).toEqual({ openai: "valid" });
  });
});

describe("keyring access", () => {
  it("leaves the keyring alone while no key is stored, saved or decrypted", () => {
    expect(loadAllKeys()).toEqual({});
    setKey("openai", "  ");
    expect(keyring.checks).toBe(0);
    expect(reports).toEqual([]);
  });
  it("refuses a key it cannot encrypt, writes nothing and reports the keyring missing", () => {
    keyring.available = false;
    expect(() => setKey("openai", "secret")).toThrow("No system keyring");
    expect(disk.files.has(target)).toBe(false);
    expect(reports).toEqual([false]);
  });
  it("keeps stored keys while the keyring is gone and reads them once it is back", () => {
    setKey("openai", "kept");
    keyring.available = false;
    expect(loadAllKeys()).toEqual({});
    keyring.available = true;
    expect(loadAllKeys()).toEqual({ openai: "kept" });
    expect(reports).toEqual([true, false, true]);
  });
});

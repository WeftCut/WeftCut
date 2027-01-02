import { describe, expect, it } from "vitest";
import { loadNativeDecodeWith } from "./native-decode";

describe("loadNativeDecodeWith", () => {
  it("returns the backend, version, and advertised lanes when require succeeds", () => {
    const fakeInstance = { marker: true };
    const mod = {
      NativeDecode: class {
        static instance = fakeInstance;
      },
      versionInfo: () => "avcodec=61 avutil=59",
      capabilities: () => ["software", "d3d11va"],
    };
    const r = loadNativeDecodeWith(() => mod as never, null);
    expect(r.backend).not.toBeNull();
    expect(r.version).toBe("avcodec=61 avutil=59");
    expect(r.lanes).toEqual(["software", "d3d11va"]);
    expect(r.reason).toBeNull();
  });

  it("degrades to unavailable (no advertised lanes) when require throws (missing DLL)", () => {
    const r = loadNativeDecodeWith(
      () => { throw new Error("The specified module could not be found."); },
      null,
    );
    expect(r.backend).toBeNull();
    expect(r.reason).toContain("could not be found");
    expect(r.version).toBeNull();
    expect(r.lanes).toEqual([]);
  });

  it("reports the napi loader's chained load errors, not its npm hint", () => {
    const wrapper = new Error("Cannot find native binding. npm has a bug related to optional dependencies");
    wrapper.cause = new Error("index.win32-x64-msvc.node: An Application Control policy has blocked this file.");
    const r = loadNativeDecodeWith(() => { throw wrapper; }, null);
    expect(r.reason).toContain("Application Control policy has blocked");
    expect(r.reason).not.toContain("npm has a bug");
  });

  it("prepends the DLL dir to PATH before requiring (Windows contract)", () => {
    const seen: string[] = [];
    const prevPath = process.env.PATH;
    loadNativeDecodeWith(
      () => { seen.push(process.env.PATH ?? ""); throw new Error("stop"); },
      "C:\\bundled\\native-decode",
    );
    expect(seen[0]!.startsWith("C:\\bundled\\native-decode")).toBe(true);
    expect(process.env.PATH).toBe(prevPath); // restored on failure
  });
});

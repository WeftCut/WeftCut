/// <reference types="node" />
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { UnsupportedInputFormatError } from "mediabunny";
import { fileURLToPath } from "node:url";
import { makeRangeFetchMock } from "./testing/rangeFetchMock";
import { openMediaInput } from "./mediaInput";

function fixture(name: string): Uint8Array {
  const p = fileURLToPath(
    new URL(`../../../../fixtures/media/${name}`, import.meta.url),
  );
  return new Uint8Array(readFileSync(p));
}

describe.each([["tiny.mp4"], ["tiny.mkv"]])("openMediaInput(%s)", (name) => {
  it("yields a decodable video track + first key packet, reading lazily", async () => {
    const buf = fixture(name);
    const mock = makeRangeFetchMock(buf);
    vi.stubGlobal("fetch", mock.fetch);

    const opened = await openMediaInput("weftcut-media://clip");
    const config = await opened.videoTrack.getDecoderConfig();
    expect(config).not.toBeNull();
    expect(config!.codec).toMatch(/^avc1\./); // H.264 in both containers

    const first = await opened.packetSink.getKeyPacket(0);
    expect(first).not.toBeNull();
    expect(first!.type).toBe("key");
    expect(first!.data.byteLength).toBeGreaterThan(0);

    // Laziness mechanism: every read went through a bounded Range request —
    // MediaRangeSource never issued an unranged full-file fetch (the access
    // pattern that would blow the heap). The heap-flat-regardless-of-duration
    // invariant itself needs a runtime soak; a sub-cache-size fixture is read
    // whole either way, so byte-count can't prove it here.
    expect(mock.fullFetches()).toBe(0);
    expect(mock.readCalls()).toBeGreaterThanOrEqual(2);

    opened.dispose();
    vi.unstubAllGlobals();
  });

  it("times every packet in whole ticks of the track's time resolution", async () => {
    // DecodeClock reads the tick back from each packet's truncated
    // microsecond timestamp, which holds only if this does.
    vi.stubGlobal("fetch", makeRangeFetchMock(fixture(name)).fetch);
    const opened = await openMediaInput("weftcut-media://clip");
    const ticksPerSecond = await opened.videoTrack.getTimeResolution();
    let packets = 0;
    for (let p = await opened.packetSink.getFirstPacket(); p; p = await opened.packetSink.getNextPacket(p)) {
      const ticks = p.timestamp * ticksPerSecond;
      expect(Math.abs(ticks - Math.round(ticks)), `packet at ${p.timestamp} s`).toBeLessThan(1e-6);
      packets++;
    }
    expect(packets).toBeGreaterThan(1);
    opened.dispose();
    vi.unstubAllGlobals();
  });
});

describe("openMediaInput error handling", () => {
  it("rejects an unrecognised container", async () => {
    vi.stubGlobal("fetch", makeRangeFetchMock(new Uint8Array([1, 2, 3, 4])).fetch);
    await expect(openMediaInput("weftcut-media://bad")).rejects.toBeInstanceOf(UnsupportedInputFormatError);
    vi.unstubAllGlobals();
  });
});

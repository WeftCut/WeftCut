import { afterEach, expect, it, vi } from "vitest";
import { summaryFixture } from "../../testing/summaryFixture";

vi.mock("@/bridge/ipc", () => ({ convertFileSrc: (path: string) => path }));
vi.mock("../../ipc", async importOriginal => ({
  ...await importOriginal<object>(),
  prepareRetimedAudio: vi.fn(async () => ({ waiting: false, stems: [] })),
  reportAudioMeter: vi.fn(async () => {}),
}));
vi.mock("./AudioGraph", () => {
  const node = () => ({
    gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null, buffer: null,
  });
  return {
    AudioGraph: class {
      ctx = { currentTime: 10, state: "running", onstatechange: null, createGain: node,
        createChannelSplitter: node, createChannelMerger: node,
        createBuffer: () => ({ copyToChannel: vi.fn() }), createBufferSource: node };
      resume = vi.fn(async () => {});
      dispose = vi.fn();
      roleBusInput = node;
      setMasterMute = vi.fn();
      meterSnapshot = () => ({ rmsDb: -120, peakDb: -120 });
      roleMeterSnapshots = () => [];
    },
  };
});

import { activePreviewAudioEngine, startPreviewAudioSession } from "./previewAudioSession";
import { useProjectStore } from "../../state/projectStore";
import { playheadTimeUs, setPlayheadTimeUs } from "../../state/playheadStore";

const S = 1_000_000;
const project = (id: string) => summaryFixture({ project_id: id, root: { duration_us: 10 * S } });
let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; useProjectStore.getState().apply(null); setPlayheadTimeUs(0); vi.useRealTimers(); });

it("moves the playhead with the transport when the project is replaced", () => {
  vi.useFakeTimers();
  useProjectStore.getState().apply(project("first"));
  stop = startPreviewAudioSession();
  const engine = activePreviewAudioEngine()!;
  engine.seek(3 * S);
  expect(playheadTimeUs()).toBe(3 * S);

  useProjectStore.getState().apply(project("second"));
  expect(engine.positionUs()).toBe(0);
  expect(playheadTimeUs()).toBe(0);
});

it("keeps a seek made while no project is open from outliving the next project", () => {
  vi.useFakeTimers();
  useProjectStore.getState().apply(project("first"));
  stop = startPreviewAudioSession();
  const engine = activePreviewAudioEngine()!;
  useProjectStore.getState().apply(null);
  engine.seek(S);

  useProjectStore.getState().apply(project("first"));
  expect(playheadTimeUs()).toBe(engine.positionUs());
});

it("keeps the position across an edit of the same project", () => {
  vi.useFakeTimers();
  useProjectStore.getState().apply(project("first"));
  stop = startPreviewAudioSession();
  const engine = activePreviewAudioEngine()!;
  engine.seek(3 * S);

  useProjectStore.getState().apply(project("first"));
  expect(engine.positionUs()).toBe(3 * S);
  expect(playheadTimeUs()).toBe(3 * S);
});

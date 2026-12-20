import { afterEach, expect, it, vi } from "vitest";
import type { Ticker } from "pixi.js";
import { PlaybackEngine, type PlaybackEngineInit } from "./PlaybackEngine";
import { PreviewAudioEngine } from "./audio/PreviewAudioEngine";
import type { AudioGraph } from "./audio/AudioGraph";
import type { Compositor } from "./Compositor";
import { summaryFixture, ROOT_ID } from "../testing/summaryFixture";

afterEach(() => vi.useRealTimers());
it("reports the position the last tick handed to the compositor", () => {
  const graph = { ctx: { state: "running", currentTime: 10 },
    resume: async () => {}, dispose: vi.fn() } as unknown as AudioGraph;
  const audio = new PreviewAudioEngine(graph, () => null);
  audio.setProject(summaryFixture(), ROOT_ID);
  const compositor = { setMasterPlayState: vi.fn(), setScrubbing: vi.fn(), setOutputClock: vi.fn(),
    setAnchorTime: vi.fn(), noteFrameInterval: vi.fn(), compositeFrame: vi.fn() } as unknown as Compositor;
  let tick!: () => void;
  const ticker = { add: (callback: () => void) => { tick = callback; }, remove: vi.fn(),
    lastTime: 0, elapsedMS: 16 } as unknown as Ticker;
  const playback = new PlaybackEngine({ compositor, ticker, audio });
  const handedToCompositor = audio.positionUs() + 17_000;
  vi.spyOn(audio, "positionUs").mockReturnValue(handedToCompositor);
  try {
    expect(playback.tickPositionUs()).toBeNull();
    tick();
    expect(compositor.compositeFrame).toHaveBeenCalledWith(handedToCompositor);
    expect(playback.tickPositionUs()).toBe(handedToCompositor);
  } finally {
    playback.dispose();
    audio.dispose();
  }
});

it("detaching/replacing presentation leaves the session playing and unsubscribes the old view", async () => {
  vi.useFakeTimers();
  const graph = { ctx: { state: "running", currentTime: 10 },
    resume: async () => {}, dispose: vi.fn() } as unknown as AudioGraph;
  const audio = new PreviewAudioEngine(graph, () => null);
  audio.setProject(summaryFixture(), ROOT_ID);
  const compositor = { setMasterPlayState: vi.fn(), setScrubbing: vi.fn(), setOutputClock: vi.fn() } as unknown as Compositor;
  const ticker = { add: vi.fn(), remove: vi.fn() } as unknown as Ticker;
  const viewer = { seek: vi.fn(), dispose: vi.fn() } as unknown as NonNullable<PlaybackEngineInit["viewer"]>;
  const first = new PlaybackEngine({ compositor, ticker, audio, viewer });
  audio.play();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  expect(audio.isPlaying()).toBe(true);
  expect(viewer.seek).toHaveBeenCalledWith(true);
  first.dispose();
  vi.mocked(compositor.setMasterPlayState).mockClear();
  expect(audio.isPlaying()).toBe(true);
  expect(graph.dispose).not.toHaveBeenCalled();
  const secondCompositor = { setMasterPlayState: vi.fn(), setScrubbing: vi.fn(), setOutputClock: vi.fn() } as unknown as Compositor;
  const secondViewer = { seek: vi.fn(), dispose: vi.fn() } as unknown as NonNullable<PlaybackEngineInit["viewer"]>;
  const second = new PlaybackEngine({ compositor: secondCompositor, ticker, audio, viewer: secondViewer });
  expect(secondCompositor.setMasterPlayState).toHaveBeenCalledWith(true);
  audio.pause();
  expect(secondCompositor.setMasterPlayState).toHaveBeenLastCalledWith(false);
  expect(secondViewer.seek).toHaveBeenLastCalledWith(false);
  expect(compositor.setMasterPlayState).not.toHaveBeenCalled();
  second.dispose(); audio.dispose();
  expect(graph.dispose).toHaveBeenCalledOnce();
});

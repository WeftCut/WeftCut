import { describe, expect, it } from "vitest";
import { RECORDING_SAMPLE_RATE as RATE, SCREEN_RECORDING_FPS } from "../../shared/screenRecording";
import { RecordingAudio } from "./recordingAudio";

describe.each(SCREEN_RECORDING_FPS)("recording sound at %i fps", fps => {
  const slot = RATE / fps;
  const packet = RATE / 100;

  it("keeps the active parts of packets crossing Start and Resume and excludes pauses", () => {
    const output: number[] = [];
    const audio = new RecordingAudio(1, fps, 100, pcm => output.push(...pcm));
    audio.add(0, new Int16Array(packet).fill(9), 1);
    audio.add(95, new Int16Array(packet).fill(1), 1);
    audio.settle(1);
    audio.resume(2000);
    audio.add(1980, new Int16Array(packet).fill(9), 2);
    audio.add(1995, new Int16Array(packet).fill(2), 2);
    audio.settle(2);
    expect(output).toHaveLength(slot * 2);
    expect(output.filter(x => x === 1)).toHaveLength(packet / 2);
    expect(output.indexOf(2)).toBe(slot);
    expect(output.filter(x => x === 2)).toHaveLength(packet / 2);
    expect(output).not.toContain(9);
  });

  it("fills lost stereo packets with silence without moving the next sound", () => {
    const output: number[] = [];
    const audio = new RecordingAudio(2, fps, 0, pcm => output.push(...pcm));
    audio.add(0, new Int16Array(packet * 2).fill(1), 1);
    audio.add(100, new Int16Array([2, 3]), fps / 10 + 1);
    audio.settle(fps / 10 + 1);
    expect(output.slice(RATE / 5, RATE / 5 + 2)).toEqual([2, 3]);
    expect(output.slice(packet * 2, RATE / 5).every(x => x === 0)).toBe(true);
    expect(output).toHaveLength((fps / 10 + 1) * slot * 2);
  });

  it("never commits audio past the last claimed slot even when a batch fills before Pause", () => {
    let written = 0;
    const audio = new RecordingAudio(1, fps, 0, pcm => { written += pcm.length; });
    for (let ms = 0; ms < 500; ms += 10) {
      audio.add(ms, new Int16Array(packet), Math.max(1, Math.floor(ms * fps / 1000)));
    }
    const slots = fps / 2 - 1;
    audio.settle(slots);
    expect(written).toBe(slots * slot);
  });
});

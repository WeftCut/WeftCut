import { describe, expect, it } from 'vitest';
import { DEFAULT_RECORDING_SETTINGS, RECORDING_COUNTDOWNS, readRecordingSettings } from './recording';

describe('the recording countdown setting', () => {
  it('is off unless asked for: a recording starts at Start', () => {
    expect(DEFAULT_RECORDING_SETTINGS.countdown).toBe(0);
    expect(readRecordingSettings({}).countdown).toBe(0);
    expect(readRecordingSettings(undefined).countdown).toBe(0);
  });

  it.each(RECORDING_COUNTDOWNS)('keeps the offered length %i', (countdown) => {
    expect(readRecordingSettings({ countdown }).countdown).toBe(countdown);
  });

  it.each([4, -3, 3.5, '3', null, true, 60])('replaces %j, which it does not offer, with off', (countdown) => {
    expect(readRecordingSettings({ countdown })).toEqual({ ...DEFAULT_RECORDING_SETTINGS, countdown: 0 });
  });

  it('leaves the other settings as stored', () => {
    expect(readRecordingSettings({ fps: 30, minimize: true, countdown: 'soon' })).toEqual({
      ...DEFAULT_RECORDING_SETTINGS, fps: 30, minimize: true,
    });
  });
});

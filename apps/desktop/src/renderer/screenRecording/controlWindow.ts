// The floating recording control: the recorded time, Pause and Stop, in a
// small always-on-top window main keeps out of the recording. It reads its
// state from main and can only ask to pause, resume or stop.
import { recordedMs, type ScreenRecordingClock, type ScreenRecordingControlApi } from '../../shared/screenRecording';
import { LAYOUT_THEMES, readLayoutTheme } from '../../shared/layout-theme';
import { elapsedLabel } from './elapsed';
import './controlWindow.css';
import '../styles/layout-theme.css';

const api = (window as unknown as { recordingControl: ScreenRecordingControlApi }).recordingControl;

async function mount(): Promise<void> {
  const elapsed = document.querySelector<HTMLSpanElement>('#elapsed')!;
  const source = document.querySelector<HTMLSpanElement>('#source')!;
  const pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const stop = document.querySelector<HTMLButtonElement>('#stop')!;
  let clock: ScreenRecordingClock | null = null;
  let labels = { stop: '', pause: '', resume: '' };

  const show = (): void => {
    if (!clock) return;
    const paused = clock.pausedAt !== null;
    document.body.dataset.state = paused ? 'paused' : 'recording';
    elapsed.textContent = elapsedLabel(recordedMs(clock, Date.now()));
    const name = paused ? labels.resume : labels.pause;
    pause.title = name;
    pause.setAttribute('aria-label', name);
  };
  // Listening before the state is read: a change may arrive in between.
  api.onClock(next => {
    clock = next;
    pause.disabled = stop.disabled = false;
    show();
  });
  const state = await api.state();
  if (!state) return;
  document.documentElement.style.setProperty('--layout-font-scale', String(LAYOUT_THEMES[readLayoutTheme(state.layoutTheme)].fontScale));
  labels = state.labels;
  source.textContent = state.sourceName ?? '';
  source.title = state.sourceName ?? '';
  stop.title = labels.stop;
  stop.setAttribute('aria-label', labels.stop);
  pause.addEventListener('click', () => api.togglePause());
  stop.addEventListener('click', () => {
    pause.disabled = stop.disabled = true;
    api.stop();
  });
  if (!clock && state.clock) {
    clock = state.clock;
    pause.disabled = stop.disabled = false;
  }
  show();
  setInterval(show, 500);
}

void mount();

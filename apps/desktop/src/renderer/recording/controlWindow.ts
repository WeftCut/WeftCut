// The floating recording control: the countdown with Cancel, then the
// recorded time, Pause and Stop, in a small always-on-top window main keeps
// out of the recording. It reads its state from main and can only ask to
// pause, resume or stop; a stop during the countdown cancels.
import { recordedMs, type RecordingClock, type RecordingControlApi } from '../../shared/recording';
import { LAYOUT_THEMES, readLayoutTheme } from '../../shared/layout-theme';
import { elapsedLabel } from './elapsed';
import './controlWindow.css';
import '../styles/layout-theme.css';

const api = (window as unknown as { recordingControl: RecordingControlApi }).recordingControl;

async function mount(): Promise<void> {
  const count = document.querySelector<HTMLSpanElement>('#count')!;
  const elapsed = document.querySelector<HTMLSpanElement>('#elapsed')!;
  const source = document.querySelector<HTMLSpanElement>('#source')!;
  const pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const stop = document.querySelector<HTMLButtonElement>('#stop')!;
  const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
  let clock: RecordingClock | null = null;
  let countdown: number | null = null;
  let sourceName = '';
  let labels = { stop: '', pause: '', resume: '', cancel: '', starting: '' };

  const show = (): void => {
    if (!clock) {
      if (countdown === null) return;
      document.body.dataset.state = 'counting';
      count.textContent = String(countdown);
      source.textContent = sourceName ? `${labels.starting} · ${sourceName}` : labels.starting;
      return;
    }
    const paused = clock.pausedAt !== null;
    document.body.dataset.state = paused ? 'paused' : 'recording';
    source.textContent = sourceName;
    elapsed.textContent = elapsedLabel(recordedMs(clock, Date.now()));
    const name = paused ? labels.resume : labels.pause;
    pause.title = name;
    pause.setAttribute('aria-label', name);
  };
  // Listening before the state is read: a change may arrive in between.
  api.onCountdown(seconds => {
    countdown = seconds;
    cancel.disabled = false;
    show();
  });
  api.onClock(next => {
    clock = next;
    pause.disabled = stop.disabled = false;
    show();
  });
  const state = await api.state();
  if (!state) return;
  document.documentElement.style.setProperty('--layout-font-scale', String(LAYOUT_THEMES[readLayoutTheme(state.layoutTheme)].fontScale));
  labels = state.labels;
  sourceName = state.sourceName ?? '';
  source.title = sourceName;
  stop.title = labels.stop;
  stop.setAttribute('aria-label', labels.stop);
  cancel.textContent = labels.cancel;
  pause.addEventListener('click', () => api.togglePause());
  stop.addEventListener('click', () => {
    pause.disabled = stop.disabled = true;
    api.stop();
  });
  cancel.addEventListener('click', () => {
    cancel.disabled = true;
    api.stop();
  });
  if (countdown === null && state.countdown !== null) {
    countdown = state.countdown;
    cancel.disabled = false;
  }
  if (!clock && state.clock) {
    clock = state.clock;
    pause.disabled = stop.disabled = false;
  }
  show();
  setInterval(show, 500);
}

void mount();

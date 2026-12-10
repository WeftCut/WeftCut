// The floating recording control: the running time and Stop, in a small
// always-on-top window main keeps out of the recording. It reads its state
// from main and can only ask to stop.
import type { ScreenRecordingControlApi } from '../../shared/screenRecording';
import { LAYOUT_THEMES, readLayoutTheme } from '../../shared/layout-theme';
import { elapsedLabel } from './elapsed';
import './controlWindow.css';
import '../styles/layout-theme.css';

const api = (window as unknown as { recordingControl: ScreenRecordingControlApi }).recordingControl;

async function mount(): Promise<void> {
  // Listening before the state is read: the start may arrive in between.
  const started = new Promise<number>(resolve => api.onStarted(resolve));
  const state = await api.state();
  if (!state) return;
  document.documentElement.style.setProperty('--layout-font-scale', String(LAYOUT_THEMES[readLayoutTheme(state.layoutTheme)].fontScale));
  const elapsed = document.querySelector<HTMLSpanElement>('#elapsed')!;
  const source = document.querySelector<HTMLSpanElement>('#source')!;
  source.textContent = state.sourceName ?? '';
  source.title = state.sourceName ?? '';
  const stop = document.querySelector<HTMLButtonElement>('#stop')!;
  stop.title = state.stopLabel;
  stop.setAttribute('aria-label', state.stopLabel);
  stop.addEventListener('click', () => {
    stop.disabled = true;
    api.stop();
  });

  const startedAt = state.startedAt ?? await started;
  stop.disabled = false;
  const tick = (): void => { elapsed.textContent = elapsedLabel(Date.now() - startedAt); };
  tick();
  setInterval(tick, 500);
}

void mount();

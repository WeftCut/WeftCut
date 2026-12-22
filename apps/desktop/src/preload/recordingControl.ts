import { contextBridge, ipcRenderer } from 'electron';
import type { RecordingClock, RecordingControlApi } from '../shared/recording';

const api: RecordingControlApi = {
  state: () => ipcRenderer.invoke('recordingControl:state'),
  onClock: callback => { ipcRenderer.on('recordingControl:clock', (_e, clock: RecordingClock) => callback(clock)); },
  onCountdown: callback => { ipcRenderer.on('recordingControl:countdown', (_e, seconds: number) => callback(seconds)); },
  togglePause: () => ipcRenderer.send('recordingControl:pause'),
  stop: () => ipcRenderer.send('recordingControl:stop'),
};
contextBridge.exposeInMainWorld('recordingControl', api);

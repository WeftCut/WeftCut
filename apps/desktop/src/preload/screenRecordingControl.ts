import { contextBridge, ipcRenderer } from 'electron';
import type { ScreenRecordingClock, ScreenRecordingControlApi } from '../shared/screenRecording';

const api: ScreenRecordingControlApi = {
  state: () => ipcRenderer.invoke('screenRecordingControl:state'),
  onClock: callback => { ipcRenderer.on('screenRecordingControl:clock', (_e, clock: ScreenRecordingClock) => callback(clock)); },
  togglePause: () => ipcRenderer.send('screenRecordingControl:pause'),
  stop: () => ipcRenderer.send('screenRecordingControl:stop'),
};
contextBridge.exposeInMainWorld('recordingControl', api);

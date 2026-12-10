import { contextBridge, ipcRenderer } from 'electron';
import type { ScreenRecordingControlApi } from '../shared/screenRecording';

const api: ScreenRecordingControlApi = {
  state: () => ipcRenderer.invoke('screenRecordingControl:state'),
  onStarted: callback => { ipcRenderer.on('screenRecordingControl:started', (_e, startedAt: number) => callback(startedAt)); },
  stop: () => ipcRenderer.send('screenRecordingControl:stop'),
};
contextBridge.exposeInMainWorld('recordingControl', api);

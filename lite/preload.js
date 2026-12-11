const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pal', {
  getModelInfo: () => ipcRenderer.invoke('model-info'),
  onSettings: (cb) => ipcRenderer.on('settings', (_e, s) => cb(s)),
  onWindows: (cb) => ipcRenderer.on('windows', (_e, list) => cb(list)),
});

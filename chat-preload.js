const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('chat', {
  submit: (text) => ipcRenderer.send('chat-submit', text),
  cancel: () => ipcRenderer.send('chat-cancel'),
  onMode: (cb) => ipcRenderer.on('chat-mode', (_e, mode, city) => cb(mode, city)),
});

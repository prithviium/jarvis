const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvis', {
  onToggle: (cb) => ipcRenderer.on('toggle', () => cb('ask')),
  onWake: (cb) => ipcRenderer.on('wake', () => cb()),
  onOpenMic: (cb) => ipcRenderer.on('open-mic', (_e, on) => cb(on)),
  onConfig: (cb) => ipcRenderer.on('config', (_e, c) => cb(c)),
  log: (msg) => ipcRenderer.send('log', msg),
  problem: (kind) => ipcRenderer.send('problem', kind),
  listenEnd: () => ipcRenderer.send('listen-end'),
  onDictate: (cb) => ipcRenderer.on('dictate', () => cb('dictate')),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onPointer: (cb) => ipcRenderer.on('pointer', (_e, r) => cb(r)),
  onCaption: (cb) => ipcRenderer.on('caption', (_e, c) => cb(c)),
  listenStarted: () => ipcRenderer.send('listen-start'),
  sendAudio: (buf, mode, skipMs) => ipcRenderer.send('audio', buf, mode, skipMs),
  interactive: (on) => ipcRenderer.send('interactive', on),
  menu: () => ipcRenderer.send('menu'),
});

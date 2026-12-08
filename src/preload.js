const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => {
  const handler = (_e, ...args) => fn(...args);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  op: (name, ...args) => ipcRenderer.invoke('op', name, ...args),
  attach: (id) => ipcRenderer.invoke('pty:attach', id),
  restart: (id) => ipcRenderer.invoke('pty:restart', id),
  write: (id, data) => ipcRenderer.send('pty:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  installHelpers: (alias) => ipcRenderer.invoke('helpers:install', alias),
  openExternal: (url) => ipcRenderer.send('open:external', url),
  copy: (text) => ipcRenderer.send('clipboard:write', text),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:folder', defaultPath),
  pickBackground: () => ipcRenderer.invoke('dialog:background'),
  pickFile: (defaultPath) => ipcRenderer.invoke('dialog:file', defaultPath),
  testHost: (host) => ipcRenderer.invoke('host:test', host),
  sync: (projectId, direction, opts) => ipcRenderer.invoke('sync:run', projectId, direction, opts),
  cancelSync: (projectId) => ipcRenderer.send('sync:cancel', projectId),
  onSyncLine: on('sync:line'),
  liveSync: (projectId) => ipcRenderer.invoke('livesync:start', projectId),
  liveSyncControl: (projectId, action) => ipcRenderer.invoke('livesync:control', projectId, action),
  resolveConflict: (projectId, root, keep) => ipcRenderer.invoke('livesync:resolve', projectId, root, keep),
  onLiveSync: on('livesync'),
  onState: on('state'),
  onData: on('pty:data'),
  onStatus: on('pty:status'),
  onTx: on('pty:tx'),
  onQuota: on('quota'),
  onOverview: on('overview'),
  onAttention: on('attention'),
  onFocusPane: on('focus-pane'),
  onMenu: on('menu'),
  onQuitHold: on('quit-hold'),
});

const { contextBridge, ipcRenderer } = require('electron');

function makeListener(channel) {
  return (callback) => {
    const wrapped = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  };
}

contextBridge.exposeInMainWorld('aura', {
  getInitialState: () => ipcRenderer.invoke('aura:get-initial-state'),
  updateSettings: (patch) => ipcRenderer.invoke('aura:update-settings', patch),
  resetSettings: () => ipcRenderer.invoke('aura:reset-settings'),
  setEditMode: (enabled) => ipcRenderer.invoke('aura:set-edit-mode', enabled),
  toggleNightMode: (force) => ipcRenderer.invoke('aura:toggle-night-mode', force),
  toggleVisibility: (force) => ipcRenderer.invoke('aura:toggle-visibility', force),
  reattachWallpaper: () => ipcRenderer.invoke('aura:reattach-wallpaper'),
  mediaControl: (action) => ipcRenderer.invoke('aura:media-control', action),
  openSettings: () => ipcRenderer.invoke('aura:open-settings'),
  clearLyricsCache: () => ipcRenderer.invoke('aura:clear-lyrics-cache'),
  quitApp: () => ipcRenderer.invoke('aura:quit'),

  onAudio: makeListener('aura:audio'),
  onMedia: makeListener('aura:media'),
  onLyrics: makeListener('aura:lyrics'),
  onSettings: makeListener('aura:settings'),
  onRuntime: makeListener('aura:runtime')
});

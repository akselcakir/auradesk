const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { spawn } = require('child_process');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  globalShortcut,
  screen
} = require('electron');

const { SettingsStore } = require('./settings');
const { LyricsService } = require('./lyrics');

// Ensure transparent windows & smooth GPU canvas on Windows 10
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let settingsStore = null;
let lyricsService = null;
let helperProc = null;
let tray = null;

let overlayWin = null;
let settingsWin = null;
let nightWin = null;
let isQuitting = false;

const runtime = {
  editMode: false,
  nightModeOpen: false,
  covered: false,
  fullscreen: false,
  wallpaperAttached: false,
  activeAudioApps: [],
  helperConnected: false
};

let latestMedia = { active: false };
let latestLyrics = { found: false, synced: false, lines: [], plain: '' };
let lastLyricsTrackKey = '';
let lastSentAudioPaused = false;

// =========================================================================
// PROGRAMMATIC TRAY ICON (32x32 glowing wave ring PNG — zero external asset)
// =========================================================================

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createTrayIcon() {
  const size = 32;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const off = rowOff + 1 + x * 4;

      // Glowing violet-cyan gradient ring + center wave dot
      const ringDist = Math.abs(dist - 10.5);
      const t = (x + y) / (size * 2);
      const r = Math.round(118 * (1 - t) + 56 * t);
      const g = Math.round(92 * (1 - t) + 217 * t);
      const b = Math.round(255 * (1 - t) + 245 * t);

      let alpha = 0;
      if (ringDist < 3.1) {
        alpha = Math.max(0, Math.min(255, Math.round((1 - ringDist / 3.1) * 255 * 1.35)));
      }
      if (dist < 4.2) {
        const inner = Math.max(0, Math.min(255, Math.round((1 - dist / 4.2) * 240)));
        alpha = Math.max(alpha, inner);
      }

      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = alpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);

  return nativeImage.createFromBuffer(png);
}

// =========================================================================
// NATIVE HELPER BRIDGE (WASAPI + SMTC + WIN32 WORKERW + OCCLUSION)
// =========================================================================

function sendToHelper(obj) {
  if (helperProc && helperProc.stdin && !helperProc.killed) {
    try {
      helperProc.stdin.write(JSON.stringify(obj) + '\n');
    } catch {}
  }
}

function getPhysicalRectForDisplay(d) {
  const origin = screen.dipToScreenPoint({ x: d.bounds.x, y: d.bounds.y });
  const w = Math.round(d.size.width * (d.scaleFactor || 1));
  const h = Math.round(d.size.height * (d.scaleFactor || 1));
  return { x: origin.x, y: origin.y, w, h };
}

function getSelectedTargetRect() {
  const displays = screen.getAllDisplays();
  const s = settingsStore.get();
  const idx = s.general.monitorIndex;

  // -1 means span across all monitors so widgets can be dragged anywhere across both screens
  if (idx === -1 && displays.length > 1) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
    for (const d of displays) {
      minX = Math.min(minX, d.bounds.x);
      minY = Math.min(minY, d.bounds.y);
      maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
      maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
      const pr = getPhysicalRectForDisplay(d);
      pMinX = Math.min(pMinX, pr.x);
      pMinY = Math.min(pMinY, pr.y);
      pMaxX = Math.max(pMaxX, pr.x + pr.w);
      pMaxY = Math.max(pMaxY, pr.y + pr.h);
    }
    return {
      dip: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
      phys: { x: pMinX, y: pMinY, w: pMaxX - pMinX, h: pMaxY - pMinY }
    };
  }

  const clampedIdx = Math.max(0, Math.min(displays.length - 1, idx || 0));
  const d = displays[clampedIdx] || screen.getPrimaryDisplay();
  const pr = getPhysicalRectForDisplay(d);
  return {
    dip: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
    phys: pr
  };
}

function getMonitorList() {
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  const list = displays.map((d, i) => {
    const pr = getPhysicalRectForDisplay(d);
    return {
      index: i,
      label: `Ekran ${i + 1} (${pr.w}×${pr.h})${d.id === primaryId ? ' — Ana' : ''}`,
      bounds: d.bounds,
      scaleFactor: d.scaleFactor
    };
  });
  if (displays.length > 1) {
    list.push({
      index: -1,
      label: `Tüm Ekranlar (${displays.length} Ekran Birleşik)`,
      bounds: null,
      scaleFactor: 1
    });
  }
  return list;
}

function getOverlayHwndNumber() {
  if (!overlayWin || overlayWin.isDestroyed()) return 0;
  const buf = overlayWin.getNativeWindowHandle();
  if (buf.length >= 8) return Number(buf.readBigInt64LE(0));
  return buf.readInt32LE(0);
}

function syncAudioPauseState() {
  const s = settingsStore.get();
  const settingsOpen = !!(settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible());
  const shouldPause =
    !s.general.visible && !runtime.nightModeOpen && !settingsOpen
      ? true
      : s.general.pauseWhenCovered &&
        runtime.covered &&
        !runtime.nightModeOpen &&
        !settingsOpen &&
        !runtime.editMode &&
        s.general.placement === 'wallpaper';

  if (shouldPause !== lastSentAudioPaused) {
    lastSentAudioPaused = shouldPause;
    sendToHelper({ cmd: 'set_audio_paused', paused: shouldPause });
    broadcast('aura:runtime', getRuntimeSnapshot());
  }
}

function startNativeHelper() {
  const helperPath = path.join(__dirname, '..', 'native', 'AuraHelper.exe');
  if (!fs.existsSync(helperPath)) {
    console.error('AuraHelper.exe not found at:', helperPath);
    return;
  }

  helperProc = spawn(helperPath, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stdoutBuf = '';
  helperProc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        handleHelperMessage(JSON.parse(line));
      } catch {}
    }
  });

  helperProc.stderr.on('data', (d) => {
    console.error('[AuraHelper stderr]', d.toString());
  });

  helperProc.on('exit', () => {
    runtime.helperConnected = false;
    if (!isQuitting) {
      setTimeout(startNativeHelper, 1500);
    }
  });
}

function handleHelperMessage(msg) {
  if (!msg || !msg.type) return;

  if (msg.type === 'ready') {
    runtime.helperConnected = true;
    const s = settingsStore.get();
    sendToHelper({ cmd: 'set_fps', fps: s.general.fpsCap || 60 });
    sendToHelper({
      cmd: 'set_filter',
      mode: s.audio.appFilterMode || 'all',
      target: s.audio.appFilterTarget || ''
    });
    if (overlayWin && !overlayWin.isDestroyed()) {
      applyOverlayPlacement();
    }
    broadcast('aura:runtime', getRuntimeSnapshot());
  } else if (msg.type === 'audio') {
    // Only send high-frequency audio frames to actually visible windows (skip hidden/minimized settings)
    for (const win of [overlayWin, settingsWin, nightWin]) {
      if (win && !win.isDestroyed() && win.webContents && win.isVisible() && !win.isMinimized()) {
        win.webContents.send('aura:audio', msg);
      }
    }
  } else if (msg.type === 'media') {
    latestMedia = msg;
    broadcast('aura:media', msg);
    maybeFetchLyrics(msg);
  } else if (msg.type === 'audio_apps') {
    runtime.activeAudioApps = msg.apps || [];
    broadcast('aura:runtime', getRuntimeSnapshot());
  } else if (msg.type === 'occlusion') {
    runtime.covered = !!msg.covered;
    runtime.fullscreen = !!msg.fullscreen;
    syncAudioPauseState();
    broadcast('aura:runtime', getRuntimeSnapshot());
  } else if (msg.type === 'wallpaper_status') {
    runtime.wallpaperAttached = !!msg.attached;
    broadcast('aura:runtime', getRuntimeSnapshot());
  } else if (msg.type === 'wallpaper_reattached') {
    runtime.wallpaperAttached = true;
    broadcast('aura:runtime', getRuntimeSnapshot());
  } else if (msg.type === 'error') {
    console.warn('[AuraHelper]', msg.source, msg.message);
  }
}

async function maybeFetchLyrics(media) {
  const s = settingsStore.get();
  if (!media || !media.active || !media.title) {
    lastLyricsTrackKey = '';
    latestLyrics = { found: false, synced: false, lines: [], plain: '' };
    broadcast('aura:lyrics', latestLyrics);
    return;
  }

  const key = `${media.artist || ''}|${media.title || ''}`;
  if (key === lastLyricsTrackKey) return;
  lastLyricsTrackKey = key;

  if (!s.lyrics.enabled) {
    latestLyrics = { found: false, synced: false, lines: [], plain: '' };
    broadcast('aura:lyrics', latestLyrics);
    return;
  }

  const res = await lyricsService.getLyrics({
    title: media.title,
    artist: media.artist,
    album: media.album,
    duration: media.duration,
    fetchOnline: s.lyrics.fetchOnline
  });

  // Guard against race if track changed while fetching
  if (key === lastLyricsTrackKey) {
    latestLyrics = res;
    broadcast('aura:lyrics', res);
  }
}

// =========================================================================
// WINDOWS MANAGEMENT
// =========================================================================

function broadcast(channel, payload) {
  for (const win of [overlayWin, settingsWin, nightWin]) {
    if (win && !win.isDestroyed() && win.webContents) {
      win.webContents.send(channel, payload);
    }
  }
}

function getRuntimeSnapshot() {
  return {
    ...runtime,
    audioPaused: lastSentAudioPaused,
    monitors: getMonitorList()
  };
}

function recreateOverlayWindow() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    const { phys } = getSelectedTargetRect();
    sendToHelper({
      cmd: 'detach_wallpaper',
      hwnd: getOverlayHwndNumber(),
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h,
      topmost: false
    });
    runtime.wallpaperAttached = false;
    const oldWin = overlayWin;
    overlayWin = null;
    oldWin.destroy();
  }
  createOverlayWindow();
}

function createOverlayWindow() {
  const { dip } = getSelectedTargetRect();
  const { x, y, width, height } = dip;

  overlayWin = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,
    backgroundColor: '#00000000',
    opacity: 0,
    frame: false,
    skipTaskbar: true,
    hasShadow: false,
    resizable: true,
    movable: false,
    focusable: false,
    enableLargerThanScreen: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  overlayWin.loadFile(path.join(__dirname, '..', 'renderer', 'overlay.html'));

  overlayWin.once('ready-to-show', () => {
    const s = settingsStore.get();
    if (s.general.visible) {
      applyOverlayPlacement();
    }
  });

  overlayWin.on('closed', () => {
    overlayWin = null;
  });
}

function applyOverlayPlacement() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  const s = settingsStore.get();
  const { dip, phys } = getSelectedTargetRect();
  const hwnd = getOverlayHwndNumber();

  if (!s.general.visible) {
    overlayWin.hide();
    syncAudioPauseState();
    return;
  }

  if (runtime.editMode) {
    // Interactive edit mode: detach from WorkerW, bring on top, enable mouse dragging
    sendToHelper({
      cmd: 'detach_wallpaper',
      hwnd,
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h,
      topmost: true
    });
    overlayWin.setBounds(dip);
    overlayWin.setOpacity(1);
    overlayWin.setFocusable(true);
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.setIgnoreMouseEvents(false);
    overlayWin.show();
    overlayWin.focus();
  } else if (s.general.placement === 'wallpaper') {
    // Behind desktop icons on Windows 10 WorkerW:
    // Keep opacity 0 while showing + attaching so it NEVER flashes on top, then fade in cleanly
    overlayWin.setAlwaysOnTop(false);
    overlayWin.setFocusable(false);
    overlayWin.setIgnoreMouseEvents(true, { forward: false });
    if (!overlayWin.isVisible()) {
      overlayWin.setOpacity(0);
      overlayWin.showInactive();
    }
    sendToHelper({
      cmd: 'attach_wallpaper',
      hwnd,
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h
    });
    // Re-enforce exact physical bounds once after Windows/Electron settles mixed-DPI, then reveal
    setTimeout(() => {
      if (!overlayWin || overlayWin.isDestroyed() || runtime.editMode) return;
      sendToHelper({
        cmd: 'attach_wallpaper',
        hwnd: getOverlayHwndNumber(),
        x: phys.x,
        y: phys.y,
        w: phys.w,
        h: phys.h
      });
      overlayWin.setOpacity(1);
    }, 140);
  } else if (s.general.placement === 'topmost') {
    sendToHelper({
      cmd: 'detach_wallpaper',
      hwnd,
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h,
      topmost: true
    });
    overlayWin.setBounds(dip);
    overlayWin.setOpacity(1);
    overlayWin.setFocusable(false);
    overlayWin.setAlwaysOnTop(true, 'floating');
    overlayWin.setIgnoreMouseEvents(true, { forward: false });
    if (!overlayWin.isVisible()) overlayWin.showInactive();
  } else {
    // 'floating' normal background window (click-through, behind active apps)
    sendToHelper({
      cmd: 'detach_wallpaper',
      hwnd,
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h,
      topmost: false
    });
    overlayWin.setBounds(dip);
    overlayWin.setOpacity(1);
    overlayWin.setFocusable(false);
    overlayWin.setAlwaysOnTop(false);
    overlayWin.setIgnoreMouseEvents(true, { forward: false });
    if (!overlayWin.isVisible()) overlayWin.showInactive();
  }

  syncAudioPauseState();
  updateTrayMenu();
}

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    syncAudioPauseState();
    return;
  }

  settingsWin = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 820,
    minHeight: 560,
    title: 'AuraDesk — Ayarlar',
    backgroundColor: '#09090d',
    autoHideMenuBar: true,
    icon: createTrayIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  settingsWin.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'));

  settingsWin.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      settingsWin.hide();
      syncAudioPauseState();
    }
  });

  settingsWin.on('show', () => syncAudioPauseState());
  settingsWin.on('hide', () => syncAudioPauseState());
  settingsWin.on('closed', () => {
    settingsWin = null;
    syncAudioPauseState();
  });
}

function toggleNightMode(forceState) {
  const wantOpen = typeof forceState === 'boolean' ? forceState : !runtime.nightModeOpen;

  if (!wantOpen) {
    runtime.nightModeOpen = false;
    if (nightWin && !nightWin.isDestroyed()) {
      nightWin.close();
    }
    nightWin = null;
    broadcast('aura:runtime', getRuntimeSnapshot());
    syncAudioPauseState();
    updateTrayMenu();
    return;
  }

  if (nightWin && !nightWin.isDestroyed()) {
    nightWin.focus();
    return;
  }

  const displays = screen.getAllDisplays();
  const s = settingsStore.get();
  const idx = s.general.monitorIndex >= 0 ? Math.min(displays.length - 1, s.general.monitorIndex) : 0;
  const display = displays[idx] || screen.getPrimaryDisplay();
  runtime.nightModeOpen = true;
  nightWin = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    fullscreen: true,
    frame: false,
    backgroundColor: '#000000',
    alwaysOnTop: true,
    icon: createTrayIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  nightWin.loadFile(path.join(__dirname, '..', 'renderer', 'nightmode.html'));
  nightWin.on('closed', () => {
    nightWin = null;
    runtime.nightModeOpen = false;
    broadcast('aura:runtime', getRuntimeSnapshot());
    syncAudioPauseState();
    updateTrayMenu();
  });

  broadcast('aura:runtime', getRuntimeSnapshot());
  syncAudioPauseState();
  updateTrayMenu();
}

function setEditMode(enabled) {
  runtime.editMode = !!enabled;
  if (runtime.editMode) {
    const s = settingsStore.get();
    if (!s.general.visible) {
      settingsStore.update({ general: { visible: true } });
      broadcast('aura:settings', settingsStore.get());
    }
  }
  applyOverlayPlacement();
  broadcast('aura:runtime', getRuntimeSnapshot());
}

// =========================================================================
// TRAY & GLOBAL SHORTCUTS
// =========================================================================

function updateTrayMenu() {
  if (!tray) return;
  const s = settingsStore.get();
  const menu = Menu.buildFromTemplate([
    { label: 'AuraDesk', enabled: false },
    { type: 'separator' },
    { label: 'Ayarları Aç', click: () => openSettingsWindow() },
    {
      label: runtime.editMode ? 'Konumu Kilitle ve Duvar Kağıdına Gönder' : 'Konum Düzenleme Modu (Sürükle)',
      accelerator: 'Ctrl+Alt+L',
      click: () => setEditMode(!runtime.editMode)
    },
    {
      label: runtime.nightModeOpen ? 'Gece Modunu Kapat' : 'Tam Ekran Gece Modu',
      accelerator: 'Ctrl+Alt+F',
      click: () => toggleNightMode()
    },
    {
      label: s.general.visible ? 'Masaüstünü Gizle' : 'Masaüstünü Göster',
      accelerator: 'Ctrl+Alt+M',
      click: () => {
        const next = settingsStore.update({ general: { visible: !s.general.visible } });
        broadcast('aura:settings', next);
        applyOverlayPlacement();
      }
    },
    { type: 'separator' },
    { label: 'Duvar Kağıdına Yeniden Bağla', click: () => applyOverlayPlacement() },
    { type: 'separator' },
    {
      label: 'Çıkış',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function setupTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('AuraDesk — Masaüstü Müzik Görselleştirici');
  tray.on('click', () => openSettingsWindow());
  updateTrayMenu();
}

function registerShortcuts() {
  globalShortcut.register('CommandOrControl+Alt+M', () => {
    const s = settingsStore.get();
    const next = settingsStore.update({ general: { visible: !s.general.visible } });
    broadcast('aura:settings', next);
    applyOverlayPlacement();
  });

  globalShortcut.register('CommandOrControl+Alt+F', () => {
    toggleNightMode();
  });

  globalShortcut.register('CommandOrControl+Alt+L', () => {
    setEditMode(!runtime.editMode);
  });
}

// =========================================================================
// IPC HANDLERS
// =========================================================================

function setupIpc() {
  ipcMain.handle('aura:get-initial-state', () => ({
    settings: settingsStore.get(),
    media: latestMedia,
    lyrics: latestLyrics,
    runtime: getRuntimeSnapshot()
  }));

  ipcMain.handle('aura:update-settings', (_e, patch) => {
    const prev = JSON.parse(JSON.stringify(settingsStore.get()));
    const next = settingsStore.update(patch);
    broadcast('aura:settings', next);

    if (prev.general.monitorIndex !== next.general.monitorIndex) {
      recreateOverlayWindow();
    } else if (
      prev.general.placement !== next.general.placement ||
      prev.general.visible !== next.general.visible
    ) {
      applyOverlayPlacement();
    }

    if (prev.general.fpsCap !== next.general.fpsCap) {
      sendToHelper({ cmd: 'set_fps', fps: next.general.fpsCap });
    }

    if (prev.general.pauseWhenCovered !== next.general.pauseWhenCovered) {
      syncAudioPauseState();
    }

    if (prev.general.launchAtLogin !== next.general.launchAtLogin) {
      try {
        app.setLoginItemSettings({ openAtLogin: !!next.general.launchAtLogin });
      } catch {}
    }

    if (
      prev.audio.appFilterMode !== next.audio.appFilterMode ||
      prev.audio.appFilterTarget !== next.audio.appFilterTarget
    ) {
      sendToHelper({
        cmd: 'set_filter',
        mode: next.audio.appFilterMode,
        target: next.audio.appFilterTarget
      });
    }

    if (
      (prev.lyrics.enabled !== next.lyrics.enabled || prev.lyrics.fetchOnline !== next.lyrics.fetchOnline) &&
      next.lyrics.enabled
    ) {
      lastLyricsTrackKey = '';
      maybeFetchLyrics(latestMedia);
    }

    updateTrayMenu();
    return next;
  });

  ipcMain.handle('aura:reset-settings', () => {
    const next = settingsStore.reset();
    broadcast('aura:settings', next);
    sendToHelper({ cmd: 'set_fps', fps: next.general.fpsCap });
    sendToHelper({ cmd: 'set_filter', mode: next.audio.appFilterMode, target: next.audio.appFilterTarget });
    applyOverlayPlacement();
    return next;
  });

  ipcMain.handle('aura:set-edit-mode', (_e, enabled) => {
    setEditMode(enabled);
    return runtime.editMode;
  });

  ipcMain.handle('aura:toggle-night-mode', (_e, force) => {
    toggleNightMode(force);
    return runtime.nightModeOpen;
  });

  ipcMain.handle('aura:toggle-visibility', (_e, force) => {
    const s = settingsStore.get();
    const val = typeof force === 'boolean' ? force : !s.general.visible;
    const next = settingsStore.update({ general: { visible: val } });
    broadcast('aura:settings', next);
    applyOverlayPlacement();
    return next.general.visible;
  });

  ipcMain.handle('aura:reattach-wallpaper', () => {
    applyOverlayPlacement();
    return true;
  });

  ipcMain.handle('aura:media-control', (_e, action) => {
    sendToHelper({ cmd: 'media_control', action });
    return true;
  });

  ipcMain.handle('aura:open-settings', () => {
    openSettingsWindow();
    return true;
  });

  ipcMain.handle('aura:clear-lyrics-cache', () => {
    lyricsService.clearCache();
    lastLyricsTrackKey = '';
    maybeFetchLyrics(latestMedia);
    return true;
  });

  ipcMain.handle('aura:quit', () => {
    isQuitting = true;
    app.quit();
    return true;
  });
}

// =========================================================================
// APP LIFECYCLE
// =========================================================================

app.on('second-instance', () => {
  openSettingsWindow();
});

app.whenReady().then(() => {
  settingsStore = new SettingsStore();
  lyricsService = new LyricsService();

  setupIpc();
  setupTray();
  registerShortcuts();
  startNativeHelper();
  createOverlayWindow();

  if (settingsStore.get().general.openSettingsOnLaunch) {
    openSettingsWindow();
  }

  screen.on('display-metrics-changed', () => {
    applyOverlayPlacement();
    broadcast('aura:runtime', getRuntimeSnapshot());
  });
  screen.on('display-added', () => broadcast('aura:runtime', getRuntimeSnapshot()));
  screen.on('display-removed', () => {
    applyOverlayPlacement();
    broadcast('aura:runtime', getRuntimeSnapshot());
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  if (overlayWin && !overlayWin.isDestroyed()) {
    const { phys } = getSelectedTargetRect();
    sendToHelper({
      cmd: 'detach_wallpaper',
      hwnd: getOverlayHwndNumber(),
      x: phys.x,
      y: phys.y,
      w: phys.w,
      h: phys.h,
      topmost: false
    });
  }
  sendToHelper({ cmd: 'quit' });
  if (helperProc && !helperProc.killed) {
    setTimeout(() => {
      try { helperProc.kill(); } catch {}
    }, 250);
  }
});

app.on('window-all-closed', (e) => {
  // Keep running in system tray
  if (!isQuitting) e.preventDefault();
});

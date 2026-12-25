const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULT_SETTINGS = {
  general: {
    visible: true,
    placement: 'wallpaper', // 'wallpaper' | 'floating' | 'topmost'
    monitorIndex: 0,
    pauseWhenCovered: true,
    fpsCap: 60,
    launchAtLogin: false,
    openSettingsOnLaunch: true
  },
  theme: {
    moodSync: true,
    preset: 'nebula', // 'nebula' | 'ember' | 'mint' | 'ice' | 'sunset' | 'mono' | 'custom'
    customColor: '#7c5cff',
    screenGlow: false,
    screenGlowIntensity: 0.4
  },
  visualizer: {
    enabled: true,
    style: 'ring', // 'ring' | 'bars' | 'mirror' | 'vinyl' | 'aurora' | 'waveform' | 'particles'
    x: 0.85,       // normalized 0..1 center X on screen (defaults to top-right area)
    y: 0.30,       // normalized 0..1 center Y on screen
    scale: 1.0,    // 0.5 .. 2.2
    opacity: 0.95, // 0.1 .. 1.0
    sensitivity: 1.25, // 0.3 .. 2.5
    smoothing: 0.55,   // 0.1 .. 0.9
    density: 56,       // 24 .. 64 bars/points
    glow: 0.78,        // 0.0 .. 1.0
    backdrop: 0.0,     // 0.0 .. 0.75 (0 = fully feathered transparent, no box)
    showAlbumArt: true
  },
  nowPlaying: {
    enabled: true,
    layout: 'compact', // 'compact' | 'centered' | 'cover' | 'text'
    x: 0.85,
    y: 0.49,
    scale: 1.0,
    opacity: 0.95,
    albumGlow: true,
    backdrop: 0.22
  },
  clock: {
    enabled: true,
    style: 'minimal', // 'minimal' | 'digital' | 'stacked' | 'analog'
    x: 0.85,
    y: 0.10,
    scale: 1.0,
    opacity: 0.92,
    use24h: true,
    showSeconds: false,
    showDate: true,
    useThemeColor: false,
    glow: 0.35
  },
  lyrics: {
    enabled: true,
    fetchOnline: true,
    style: 'kinetic', // 'kinetic' | 'stack' | 'karaoke'
    x: 0.50,
    y: 0.85,
    scale: 1.0,
    opacity: 0.94,
    maxWidth: 760,
    offsetMs: 0 // fine-tune lyric timing (-2000..+2000 ms)
  },
  idle: {
    enabled: false,
    delaySec: 4,
    hideVisualizer: true,
    hideNowPlaying: true,
    hideLyrics: true,
    keepClock: true
  },
  audio: {
    appFilterMode: 'all', // 'all' | 'smtc' | 'custom'
    appFilterTarget: ''
  },
  nightMode: {
    style: 'vinyl', // 'sync' | 'ring' | 'vinyl' | 'bars' | 'mirror' | 'aurora' | 'waveform' | 'particles'
    showLyrics: true,
    showClock: true,
    ambientBackdrop: true
  }
};

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const key of Object.keys(patch)) {
    const val = patch[key];
    if (val && typeof val === 'object' && !Array.isArray(val) && base[key] && typeof base[key] === 'object') {
      out[key] = deepMerge(base[key], val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

class SettingsStore {
  constructor() {
    this.dir = path.join(app.getPath('appData'), 'auradesk');
    this.filePath = path.join(this.dir, 'settings.json');
    this.data = this.load();
  }

  load() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        return deepMerge(deepClone(DEFAULT_SETTINGS), parsed);
      }
    } catch (err) {
      console.error('Failed to load settings:', err);
    }
    return deepClone(DEFAULT_SETTINGS);
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save settings:', err);
    }
  }

  get() {
    return this.data;
  }

  update(patch) {
    this.data = deepMerge(this.data, patch);
    this.save();
    return this.data;
  }

  reset() {
    this.data = deepClone(DEFAULT_SETTINGS);
    this.save();
    return this.data;
  }
}

module.exports = { SettingsStore, DEFAULT_SETTINGS };

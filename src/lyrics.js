const fs = require('fs');
const path = require('path');
const { app } = require('electron');

function sanitizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\(feat\.?[^)]*\)|\[[^\]]*\]/gi, '')
    .replace(/[^a-z0-9\u00c0-\u024f]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 90);
}

function cleanTrackMeta(title, artist) {
  const cleanTitle = String(title || '')
    .replace(/\s*[-–—]\s*(remaster(ed)?|radio edit|live|acoustic|deluxe|single version).*$/i, '')
    .replace(/\s*\((feat\.?|ft\.?|with|remaster(ed)?|official|video|audio|lyrics?)[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .trim();
  const cleanArtist = String(artist || '')
    .split(/,|&|feat\.?|ft\.?/i)[0]
    .trim();
  return { cleanTitle, cleanArtist };
}

function parseLrc(lrcText) {
  if (!lrcText || typeof lrcText !== 'string') return [];
  const lines = [];
  const rawLines = lrcText.split(/\r?\n/);
  const timeRegex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (const raw of rawLines) {
    const timestamps = [];
    let match;
    timeRegex.lastIndex = 0;
    while ((match = timeRegex.exec(raw)) !== null) {
      const min = parseInt(match[1], 10);
      const sec = parseInt(match[2], 10);
      const fracStr = match[3] || '0';
      const frac = parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10) / 1000;
      timestamps.push(min * 60 + sec + frac);
    }
    const text = raw.replace(timeRegex, '').trim();
    if (timestamps.length > 0) {
      for (const t of timestamps) {
        lines.push({ time: Math.round(t * 1000) / 1000, text });
      }
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

class LyricsService {
  constructor() {
    this.cacheDir = path.join(app.getPath('appData'), 'auradesk', 'lyrics-cache');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.memCache = new Map();
    this.inFlight = new Map();
  }

  getCachePath(key) {
    return path.join(this.cacheDir, `${key}.json`);
  }

  clearCache() {
    this.memCache.clear();
    try {
      const files = fs.readdirSync(this.cacheDir);
      for (const f of files) {
        if (f.endsWith('.json')) fs.unlinkSync(path.join(this.cacheDir, f));
      }
    } catch {}
  }

  async getLyrics({ title, artist, album, duration, fetchOnline = true }) {
    if (!title) return { found: false, synced: false, lines: [], plain: '' };

    const key = sanitizeKey(`${artist || 'unknown'}_${title}`);
    if (!key) return { found: false, synced: false, lines: [], plain: '' };

    if (this.memCache.has(key)) {
      return this.memCache.get(key);
    }

    const cachePath = this.getCachePath(key);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        this.memCache.set(key, cached);
        return cached;
      } catch {}
    }

    if (!fetchOnline) {
      return { found: false, synced: false, lines: [], plain: '' };
    }

    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const promise = this._fetchFromLrclib({ title, artist, album, duration, key, cachePath })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  async _fetchFromLrclib({ title, artist, album, duration, key, cachePath }) {
    const headers = { 'User-Agent': 'AuraDesk/1.0.0 (personal-desktop-visualizer)' };
    const { cleanTitle, cleanArtist } = cleanTrackMeta(title, artist);

    const formatResult = (item) => {
      if (!item) return null;
      const lines = parseLrc(item.syncedLyrics || '');
      const plain = item.plainLyrics || '';
      if (lines.length === 0 && !plain) return null;
      return {
        found: true,
        synced: lines.length > 0,
        lines,
        plain,
        source: 'lrclib',
        trackName: item.trackName || title,
        artistName: item.artistName || artist
      };
    };

    try {
      // 1. Exact get endpoint
      const params = new URLSearchParams();
      params.set('track_name', cleanTitle || title);
      if (cleanArtist || artist) params.set('artist_name', cleanArtist || artist);
      if (album) params.set('album_name', album);
      if (duration && duration > 5) params.set('duration', String(Math.round(duration)));

      const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
        headers,
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        const json = await res.json();
        const formatted = formatResult(json);
        if (formatted) {
          this._saveCache(key, cachePath, formatted);
          return formatted;
        }
      }
    } catch {}

    try {
      // 2. Fallback search endpoint
      const q = encodeURIComponent(`${cleanArtist || artist || ''} ${cleanTitle || title}`.trim());
      const res = await fetch(`https://lrclib.net/api/search?q=${q}`, {
        headers,
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0) {
          // Prefer synced lyrics closest in duration
          const syncedCandidates = list.filter((x) => x.syncedLyrics);
          const pool = syncedCandidates.length > 0 ? syncedCandidates : list;
          pool.sort((a, b) => {
            if (!duration || duration <= 5) return 0;
            const da = Math.abs((a.duration || duration) - duration);
            const db = Math.abs((b.duration || duration) - duration);
            return da - db;
          });
          const formatted = formatResult(pool[0]);
          if (formatted) {
            this._saveCache(key, cachePath, formatted);
            return formatted;
          }
        }
      }
    } catch {}

    const miss = { found: false, synced: false, lines: [], plain: '' };
    this.memCache.set(key, miss);
    return miss;
  }

  _saveCache(key, cachePath, data) {
    this.memCache.set(key, data);
    try {
      fs.writeFileSync(cachePath, JSON.stringify(data), 'utf8');
    } catch {}
  }
}

module.exports = { LyricsService };

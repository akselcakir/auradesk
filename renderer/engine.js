// Shared AuraDesk Visualizer, Palette / Mood Sync, Lyrics & Clock Engine
(function (global) {
  'use strict';

  const THEMES = {
    nebula: { name: 'Nebula', stops: [[139, 92, 246], [56, 189, 248], [236, 72, 153]] },
    ember:  { name: 'Ember',  stops: [[251, 146, 60], [239, 68, 68], [244, 63, 94]] },
    mint:   { name: 'Mint',   stops: [[52, 211, 153], [45, 212, 191], [56, 189, 248]] },
    ice:    { name: 'Ice',    stops: [[186, 230, 253], [96, 165, 250], [165, 180, 252]] },
    sunset: { name: 'Sunset', stops: [[251, 191, 36], [249, 115, 22], [192, 38, 211]] },
    mono:   { name: 'Mono',   stops: [[245, 245, 250], [185, 190, 205], [225, 228, 240]] }
  };

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function hexToRgb(hex) {
    const clean = String(hex || '#7c5cff').replace('#', '');
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
    const n = parseInt(full, 16);
    if (isNaN(n)) return [124, 92, 255];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return [h * 360, s, l];
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    let r, g, b;
    if (s === 0) {
      r = g = b = l;
    } else {
      const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
  }

  function make3StopFromHex(hex) {
    const [r, g, b] = hexToRgb(hex);
    const [h, s, l] = rgbToHsl(r, g, b);
    const sBoost = clamp(s, 0.35, 0.95);
    const lMid = clamp(l, 0.45, 0.72);
    return [
      hslToRgb(h - 32, sBoost, clamp(lMid + 0.06, 0.35, 0.8)),
      [r, g, b],
      hslToRgb(h + 36, sBoost, clamp(lMid - 0.04, 0.35, 0.78))
    ];
  }

  function rgbStr(rgb, a) {
    if (a === undefined) return `rgb(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0})`;
    return `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${a.toFixed(3)})`;
  }

  // Extract 3 curated vibrant stops from an Image element
  function extractPaletteFromImage(img) {
    try {
      const c = document.createElement('canvas');
      c.width = 28;
      c.height = 28;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 28, 28);
      const data = ctx.getImageData(0, 0, 28, 28).data;

      const buckets = [];
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const [h, s, l] = rgbToHsl(r, g, b);
        if (l < 0.14 || l > 0.92) continue;
        const score = (s * 1.6 + 0.25) * (1 - Math.abs(l - 0.56));
        buckets.push({ r, g, b, h, s, l, score });
      }

      if (buckets.length < 8) {
        return [[226, 232, 240], [186, 200, 224], [241, 245, 249]];
      }

      buckets.sort((a, b) => b.score - a.score);
      const primary = buckets[0];

      // Mostly grayscale album art -> pale silver-tinted aesthetic
      if (primary.s < 0.14) {
        const tint = hslToRgb(primary.h, 0.18, 0.80);
        return [[240, 244, 250], tint, [190, 202, 222]];
      }

      // Find a secondary hue at least 28 deg apart
      let secondary = buckets.find((p) => {
        const dh = Math.min(Math.abs(p.h - primary.h), 360 - Math.abs(p.h - primary.h));
        return dh > 28 && p.s > 0.22;
      });

      const c1 = hslToRgb(primary.h, clamp(primary.s * 1.15, 0.45, 0.95), clamp(primary.l, 0.52, 0.70));
      const c2 = secondary
        ? hslToRgb(secondary.h, clamp(secondary.s * 1.1, 0.45, 0.95), clamp(secondary.l, 0.50, 0.72))
        : hslToRgb(primary.h + 38, clamp(primary.s, 0.48, 0.92), 0.62);
      const c3 = hslToRgb(primary.h - 32, clamp(primary.s * 0.95, 0.42, 0.92), 0.68);
      return [c1, c2, c3];
    } catch {
      return THEMES.nebula.stops;
    }
  }

  class PaletteController {
    constructor() {
      this.current = THEMES.nebula.stops.map((c) => [...c]);
      this.target = THEMES.nebula.stops.map((c) => [...c]);
      this.albumPalette = null;
    }

    setAlbumPalette(stops) {
      this.albumPalette = stops;
    }

    updateTarget(themeSettings) {
      if (themeSettings.moodSync && this.albumPalette) {
        this.target = this.albumPalette;
      } else if (themeSettings.preset === 'custom') {
        this.target = make3StopFromHex(themeSettings.customColor);
      } else {
        const t = THEMES[themeSettings.preset] || THEMES.nebula;
        this.target = t.stops;
      }
    }

    step(dt) {
      const rate = clamp(dt * 3.2, 0.02, 0.25);
      for (let i = 0; i < 3; i++) {
        for (let ch = 0; ch < 3; ch++) {
          this.current[i][ch] = lerp(this.current[i][ch], this.target[i][ch], rate);
        }
      }
    }

    sample(t) {
      const u = clamp(t, 0, 1);
      if (u <= 0.5) {
        const k = u * 2;
        return [
          lerp(this.current[0][0], this.current[1][0], k),
          lerp(this.current[0][1], this.current[1][1], k),
          lerp(this.current[0][2], this.current[1][2], k)
        ];
      }
      const k = (u - 0.5) * 2;
      return [
        lerp(this.current[1][0], this.current[2][0], k),
        lerp(this.current[1][1], this.current[2][1], k),
        lerp(this.current[1][2], this.current[2][2], k)
      ];
    }
  }

  // =========================================================================
  // VISUALIZER RENDERER (7 STYLES)
  // =========================================================================

  class VisualizerRenderer {
    constructor() {
      this.smoothBands = new Float32Array(64);
      this.peaks = new Float32Array(64);
      this.vinylAngle = 0;
      this.vinylVel = 0;
      this.phase = 0;
      this.particles = [];
      for (let i = 0; i < 110; i++) {
        this.particles.push(this._makeParticle(true));
      }
    }

    _makeParticle(randomRadius) {
      const angle = Math.random() * Math.PI * 2;
      const dist = randomRadius ? Math.random() * 140 : 12 + Math.random() * 24;
      return {
        angle,
        dist,
        speed: 18 + Math.random() * 44,
        drift: (Math.random() - 0.5) * 0.55,
        size: 1.5 + Math.random() * 3.2,
        life: randomRadius ? Math.random() : 1.0,
        hueT: Math.random()
      };
    }

    updateAudio(audio, opts, dt) {
      const sens = opts.sensitivity || 1.2;
      const smooth = clamp(opts.smoothing ?? 0.55, 0.08, 0.92);
      const raw = (audio && audio.b) || null;

      for (let i = 0; i < 64; i++) {
        const target = raw ? clamp((raw[i] / 1000) * sens, 0, 1.35) : 0;
        const prev = this.smoothBands[i];
        const factor = target > prev ? (1 - smooth * 0.65) : (1 - smooth * 0.88);
        const val = lerp(prev, target, clamp(factor * (dt * 60), 0.06, 0.85));
        this.smoothBands[i] = val;

        if (val > this.peaks[i]) this.peaks[i] = val;
        else this.peaks[i] = Math.max(0, this.peaks[i] - dt * 0.55);
      }

      this.phase += dt;
    }

    draw(ctx, style, cx, cy, baseRadius, opts, audio, palette, albumImg, isPlaying, dt) {
      const scale = opts.scale || 1.0;
      const glow = opts.glow ?? 0.75;
      const backdrop = opts.backdrop ?? 0.0;
      const density = clamp(Math.round(opts.density || 56), 20, 64);
      const bass = clamp((audio ? audio.bass : 0) * (opts.sensitivity || 1.2), 0, 1.5);
      const beat = audio ? audio.beat || 0 : 0;
      const R = baseRadius * scale;

      ctx.save();
      ctx.translate(cx, cy);

      // Optional soft feathered ambient backdrop surface (0 = totally invisible/no box)
      if (backdrop > 0.01) {
        const bgR = (style === 'bars' || style === 'mirror' || style === 'aurora' || style === 'waveform')
          ? R * 1.95
          : R * 1.55;
        const g = ctx.createRadialGradient(0, 0, bgR * 0.15, 0, 0, bgR);
        g.addColorStop(0, `rgba(6, 8, 16, ${(backdrop * 0.85).toFixed(3)})`);
        g.addColorStop(0.68, `rgba(6, 8, 16, ${(backdrop * 0.45).toFixed(3)})`);
        g.addColorStop(1, 'rgba(6, 8, 16, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, bgR, 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft feathered ambient aura behind visualizer (never clips against a box!)
      if (glow > 0.02) {
        const auraR = R * (1.55 + bass * 0.32);
        const aura = ctx.createRadialGradient(0, 0, R * 0.1, 0, 0, auraR);
        aura.addColorStop(0, rgbStr(palette.current[0], 0.24 * glow * (0.45 + bass * 0.7)));
        aura.addColorStop(0.5, rgbStr(palette.current[1], 0.12 * glow * (0.4 + bass * 0.6)));
        aura.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = aura;
        ctx.beginPath();
        ctx.arc(0, 0, auraR, 0, Math.PI * 2);
        ctx.fill();
      }

      if (style === 'ring') {
        this._drawRing(ctx, R, density, glow, bass, beat, palette, opts.showAlbumArt ? albumImg : null);
      } else if (style === 'vinyl') {
        this._drawVinyl(ctx, R, glow, bass, beat, palette, albumImg, isPlaying, dt);
      } else if (style === 'bars') {
        this._drawBars(ctx, R, density, glow, palette);
      } else if (style === 'mirror') {
        this._drawMirror(ctx, R, density, glow, palette);
      } else if (style === 'aurora') {
        this._drawAurora(ctx, R, glow, bass, palette);
      } else if (style === 'waveform') {
        this._drawWaveform(ctx, R, glow, bass, palette);
      } else if (style === 'particles') {
        this._drawParticles(ctx, R, glow, bass, beat, palette, dt);
      } else {
        this._drawRing(ctx, R, density, glow, bass, beat, palette, opts.showAlbumArt ? albumImg : null);
      }

      ctx.restore();
    }

    _drawRing(ctx, R, density, glow, bass, beat, palette, albumImg) {
      const innerR = R * (0.58 + bass * 0.05 + beat * 0.025);
      const maxBarH = R * 0.56;
      const count = density;

      // Subtle inner pulse ring (no expensive shadowBlur)
      ctx.beginPath();
      ctx.arc(0, 0, innerR + 2, 0, Math.PI * 2);
      ctx.strokeStyle = rgbStr(palette.current[0], 0.42 + bass * 0.32);
      ctx.lineWidth = 2.2;
      ctx.stroke();

      // Radial frequency bars mirrored nicely around the circle (batched without per-bar shadowBlur)
      ctx.save();
      ctx.lineCap = 'round';
      const barWidth = Math.max(2.2, (2 * Math.PI * innerR) / count * 0.52);

      // Soft outer glow pass (single wider low-alpha stroke — 10x faster than shadowBlur)
      const half = Math.floor(count / 2);
      if (glow > 0.12) {
        ctx.lineWidth = barWidth * 2.4;
        ctx.strokeStyle = rgbStr(palette.current[1], 0.16 * glow);
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const symIdx = i < half ? i : count - 1 - i;
          const bandIdx = Math.min(63, Math.floor((symIdx / half) * 52));
          const val = this.smoothBands[bandIdx];
          const h = Math.max(3.5, Math.pow(clamp(val, 0, 1.25), 1.08) * maxBarH);
          const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          const r0 = innerR + 5;
          ctx.moveTo(cos * r0, sin * r0);
          ctx.lineTo(cos * (r0 + h), sin * (r0 + h));
        }
        ctx.stroke();
      }

      ctx.lineWidth = barWidth;
      for (let i = 0; i < count; i++) {
        const symIdx = i < half ? i : count - 1 - i;
        const bandIdx = Math.min(63, Math.floor((symIdx / half) * 52));
        const val = this.smoothBands[bandIdx];
        const h = Math.max(3.5, Math.pow(clamp(val, 0, 1.25), 1.08) * maxBarH);

        const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);

        const r0 = innerR + 5;
        const r1 = r0 + h;
        const col = palette.sample(symIdx / half);

        ctx.strokeStyle = rgbStr(col, 0.8 + clamp(val, 0, 1) * 0.2);
        ctx.beginPath();
        ctx.moveTo(cos * r0, sin * r0);
        ctx.lineTo(cos * r1, sin * r1);
        ctx.stroke();
      }
      ctx.restore();

      // Circular album cover art inside the ring
      if (albumImg && albumImg.complete && albumImg.naturalWidth > 0) {
        const artR = innerR - 4;
        ctx.save();
        ctx.beginPath();
        ctx.arc(0, 0, artR, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();

        // Cover-fit crop
        const iw = albumImg.naturalWidth;
        const ih = albumImg.naturalHeight;
        const side = Math.min(iw, ih);
        const sx = (iw - side) / 2;
        const sy = (ih - side) / 2;
        ctx.drawImage(albumImg, sx, sy, side, side, -artR, -artR, artR * 2, artR * 2);

        // Soft top glass sheen
        const sheen = ctx.createLinearGradient(-artR, -artR, artR * 0.5, artR * 0.5);
        sheen.addColorStop(0, 'rgba(255,255,255,0.16)');
        sheen.addColorStop(0.45, 'rgba(255,255,255,0.0)');
        ctx.fillStyle = sheen;
        ctx.fillRect(-artR, -artR, artR * 2, artR * 2);
        ctx.restore();

        // Crisp rim border
        ctx.beginPath();
        ctx.arc(0, 0, artR, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else {
        // Minimal dark center orb when no album art
        const orbR = innerR - 6;
        const g = ctx.createRadialGradient(-orbR * 0.25, -orbR * 0.25, 2, 0, 0, orbR);
        g.addColorStop(0, rgbStr(palette.current[0], 0.35));
        g.addColorStop(1, 'rgba(12, 14, 24, 0.55)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, orbR, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    _drawVinyl(ctx, R, glow, bass, beat, palette, albumImg, isPlaying, dt) {
      const targetVel = isPlaying ? 1.15 : 0.0;
      this.vinylVel = lerp(this.vinylVel, targetVel, clamp(dt * 3.5, 0.02, 0.2));
      this.vinylAngle = (this.vinylAngle + this.vinylVel * dt) % (Math.PI * 2);

      const discR = R * (0.92 + bass * 0.03 + beat * 0.02);

      // Reactive outer halo ring
      ctx.save();
      const ringCount = 48;
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      for (let i = 0; i < ringCount; i++) {
        const val = this.smoothBands[Math.floor((i / ringCount) * 48)];
        const ang = (i / ringCount) * Math.PI * 2 + this.phase * 0.18;
        const r0 = discR + 6;
        const r1 = r0 + 3 + val * R * 0.26;
        ctx.strokeStyle = rgbStr(palette.sample(i / ringCount), 0.35 + val * 0.6);
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * r0, Math.sin(ang) * r0);
        ctx.lineTo(Math.cos(ang) * r1, Math.sin(ang) * r1);
        ctx.stroke();
      }
      ctx.restore();

      // Vinyl disc body
      ctx.save();
      ctx.rotate(this.vinylAngle);

      // Base dark vinyl gradient
      const vg = ctx.createRadialGradient(0, 0, discR * 0.2, 0, 0, discR);
      vg.addColorStop(0, '#181820');
      vg.addColorStop(0.55, '#0d0e14');
      vg.addColorStop(0.95, '#171924');
      vg.addColorStop(1, '#262938');
      ctx.fillStyle = vg;
      ctx.beginPath();
      ctx.arc(0, 0, discR, 0, Math.PI * 2);
      ctx.fill();

      // Subtle concentric record grooves
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      for (let gr = discR * 0.48; gr < discR * 0.94; gr += 5.5) {
        ctx.beginPath();
        ctx.arc(0, 0, gr, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Colored beat-reactive groove highlight
      ctx.strokeStyle = rgbStr(palette.current[0], 0.16 + bass * 0.25);
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(0, 0, discR * 0.72, 0, Math.PI * 2);
      ctx.stroke();

      // Center album art label
      const labelR = discR * 0.42;
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, labelR, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      if (albumImg && albumImg.complete && albumImg.naturalWidth > 0) {
        const side = Math.min(albumImg.naturalWidth, albumImg.naturalHeight);
        ctx.drawImage(
          albumImg,
          (albumImg.naturalWidth - side) / 2,
          (albumImg.naturalHeight - side) / 2,
          side,
          side,
          -labelR,
          -labelR,
          labelR * 2,
          labelR * 2
        );
      } else {
        const lg = ctx.createLinearGradient(-labelR, -labelR, labelR, labelR);
        lg.addColorStop(0, rgbStr(palette.current[0], 0.95));
        lg.addColorStop(1, rgbStr(palette.current[2], 0.95));
        ctx.fillStyle = lg;
        ctx.fillRect(-labelR, -labelR, labelR * 2, labelR * 2);
      }
      ctx.restore();

      // Label rim & spindle hole
      ctx.beginPath();
      ctx.arc(0, 0, labelR, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, 0, discR * 0.045, 0, Math.PI * 2);
      ctx.fillStyle = '#07080c';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();

      // Non-rotating specular light sheen over vinyl
      ctx.save();
      const sheen = ctx.createLinearGradient(-discR, -discR, discR, discR);
      sheen.addColorStop(0.0, 'rgba(255,255,255,0.0)');
      sheen.addColorStop(0.38, 'rgba(255,255,255,0.0)');
      sheen.addColorStop(0.49, 'rgba(255,255,255,0.12)');
      sheen.addColorStop(0.60, 'rgba(255,255,255,0.0)');
      sheen.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      ctx.fillStyle = sheen;
      ctx.beginPath();
      ctx.arc(0, 0, discR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    _drawBars(ctx, R, density, glow, palette) {
      const width = R * 2.8;
      const maxH = R * 1.15;
      const baseY = R * 0.42;
      const count = Math.min(64, Math.max(20, density));
      const step = width / count;
      const barW = Math.max(2.5, step * 0.62);

      // Single shared horizontal gradient (1 gradient instead of 64 per frame, 0 shadowBlur)
      const grad = ctx.createLinearGradient(-width / 2, 0, width / 2, 0);
      grad.addColorStop(0, rgbStr(palette.current[0], 0.96));
      grad.addColorStop(0.5, rgbStr(palette.current[1], 0.96));
      grad.addColorStop(1, rgbStr(palette.current[2], 0.96));

      ctx.save();
      ctx.fillStyle = grad;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = Math.floor((i / count) * 56);
        const val = clamp(this.smoothBands[idx], 0, 1.25);
        const h = Math.max(4, val * maxH);
        const x = -width / 2 + i * step + (step - barW) / 2;
        this._roundRectPath(ctx, x, baseY - h, barW, h, barW / 2);
      }
      ctx.fill();

      // Batched floating peak caps
      ctx.fillStyle = 'rgba(255,255,255,0.82)';
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = Math.floor((i / count) * 56);
        const peak = clamp(this.peaks[idx], 0, 1.25);
        if (peak > 0.08) {
          const x = -width / 2 + i * step + (step - barW) / 2;
          const py = baseY - peak * maxH - 4;
          ctx.rect(x, py, barW, 2.5);
        }
      }
      ctx.fill();

      // Batched soft reflection
      const reflGrad = ctx.createLinearGradient(0, baseY + 3, 0, baseY + maxH * 0.36);
      reflGrad.addColorStop(0, rgbStr(palette.current[1], 0.24));
      reflGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = reflGrad;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = Math.floor((i / count) * 56);
        const val = clamp(this.smoothBands[idx], 0, 1.25);
        const h = Math.max(4, val * maxH) * 0.34;
        const x = -width / 2 + i * step + (step - barW) / 2;
        ctx.rect(x, baseY + 3, barW, h);
      }
      ctx.fill();
      ctx.restore();
    }

    _drawMirror(ctx, R, density, glow, palette) {
      const width = R * 2.9;
      const maxH = R * 0.78;
      const count = Math.min(64, Math.max(20, density));
      const step = width / count;
      const barW = Math.max(2.5, step * 0.58);

      const grad = ctx.createLinearGradient(-width / 2, 0, width / 2, 0);
      grad.addColorStop(0, rgbStr(palette.current[0], 0.92));
      grad.addColorStop(0.5, rgbStr(palette.current[1], 0.95));
      grad.addColorStop(1, rgbStr(palette.current[2], 0.92));

      ctx.save();
      ctx.fillStyle = grad;
      ctx.beginPath();
      const half = count / 2;
      for (let i = 0; i < count; i++) {
        const distFromCenter = Math.abs(i - half + 0.5) / half;
        const idx = Math.min(60, Math.floor(distFromCenter * 52));
        const val = clamp(this.smoothBands[idx], 0, 1.25);
        const h = Math.max(3, val * maxH);
        const x = -width / 2 + i * step + (step - barW) / 2;
        this._roundRectPath(ctx, x, -h, barW, h * 2, barW / 2);
      }
      ctx.fill();
      ctx.restore();
    }

    _drawAurora(ctx, R, glow, bass, palette) {
      const width = R * 3.1;
      const height = R * 1.15;
      const layers = 3;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let l = 0; l < layers; l++) {
        const col = palette.current[l];
        const pts = 26;
        ctx.beginPath();
        const yBase = (l - 1) * 16;
        ctx.moveTo(-width / 2, yBase + height * 0.4);

        for (let i = 0; i <= pts; i++) {
          const t = i / pts;
          const x = -width / 2 + t * width;
          const bandIdx = Math.min(58, Math.floor(t * 48) + l * 4);
          const amp = this.smoothBands[bandIdx];
          const env = Math.sin(t * Math.PI); // feather smoothly to 0 at edges!
          const wave = Math.sin(t * 6.5 + this.phase * (1.2 + l * 0.45) + l * 1.7) * (10 + bass * 18);
          const y = yBase - (amp * height * 0.85 + 14) * env + wave * env;
          ctx.lineTo(x, y);
        }

        ctx.lineTo(width / 2, yBase + height * 0.4);
        ctx.closePath();

        const g = ctx.createLinearGradient(0, -height, 0, height * 0.45);
        g.addColorStop(0, rgbStr(col, 0.52));
        g.addColorStop(0.65, rgbStr(col, 0.16));
        g.addColorStop(1, rgbStr(col, 0.0));
        ctx.fillStyle = g;
        ctx.fill();

        // Glowing top ribbon crest (no shadowBlur)
        ctx.strokeStyle = rgbStr(col, 0.75);
        ctx.lineWidth = 2.0;
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawWaveform(ctx, R, glow, bass, palette) {
      const width = R * 3.0;
      const ampScale = R * 0.82;
      const pts = 64;

      ctx.save();
      for (let pass = 0; pass < 2; pass++) {
        ctx.beginPath();
        for (let i = 0; i < pts; i++) {
          const t = i / (pts - 1);
          const x = -width / 2 + t * width;
          const env = Math.sin(t * Math.PI);
          const band = this.smoothBands[Math.min(63, i)];
          const osc = Math.sin(t * Math.PI * (6 + pass * 3) + this.phase * (4.2 - pass * 1.1));
          const y = osc * (band * ampScale + 4 + bass * 10) * env;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }

        const g = ctx.createLinearGradient(-width / 2, 0, width / 2, 0);
        g.addColorStop(0, rgbStr(palette.current[0], 0));
        g.addColorStop(0.15, rgbStr(palette.current[0], pass === 0 ? 0.95 : 0.45));
        g.addColorStop(0.5, rgbStr(palette.current[1], pass === 0 ? 1.0 : 0.5));
        g.addColorStop(0.85, rgbStr(palette.current[2], pass === 0 ? 0.95 : 0.45));
        g.addColorStop(1, rgbStr(palette.current[2], 0));

        ctx.strokeStyle = g;
        ctx.lineWidth = pass === 0 ? 3.2 : 1.6;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawParticles(ctx, R, glow, bass, beat, palette, dt) {
      const maxR = R * 1.45;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';

      // Center pulsing core
      const coreR = R * (0.28 + bass * 0.18 + beat * 0.08);
      const cg = ctx.createRadialGradient(0, 0, 2, 0, 0, coreR);
      cg.addColorStop(0, rgbStr(palette.current[1], 0.82));
      cg.addColorStop(0.5, rgbStr(palette.current[0], 0.35));
      cg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(0, 0, coreR, 0, Math.PI * 2);
      ctx.fill();

      for (let i = 0; i < this.particles.length; i++) {
        const p = this.particles[i];
        const boost = 1 + bass * 3.6 + beat * 4.5;
        p.dist += p.speed * boost * dt;
        p.angle += p.drift * dt;
        p.life = 1 - p.dist / maxR;

        if (p.dist >= maxR || p.life <= 0) {
          this.particles[i] = this._makeParticle(false);
          continue;
        }

        const x = Math.cos(p.angle) * p.dist;
        const y = Math.sin(p.angle) * p.dist;
        const alpha = Math.sin(clamp(p.life, 0, 1) * Math.PI) * (0.4 + bass * 0.6);
        const col = palette.sample(p.hueT);
        const r = p.size * (0.75 + bass * 0.9);

        ctx.fillStyle = rgbStr(col, clamp(alpha, 0, 1));
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    _roundRectPath(ctx, x, y, w, h, r) {
      const rr = Math.min(r, w / 2, h / 2);
      ctx.moveTo(x + rr, y);
      ctx.arcTo(x + w, y, x + w, y + h, rr);
      ctx.arcTo(x + w, y + h, x, y + h, rr);
      ctx.arcTo(x, y + h, x, y, rr);
      ctx.arcTo(x, y, x + w, y, rr);
      ctx.closePath();
    }
  }

  // =========================================================================
  // LYRICS SYNCHRONIZATION HELPER
  // =========================================================================

  function getEstimatedPosition(media, offsetMs) {
    if (!media || !media.active) return 0;
    let pos = media.position || 0;
    if (media.isPlaying && media.lastUpdatedMs) {
      const elapsed = Math.max(0, (Date.now() - media.lastUpdatedMs) / 1000);
      pos += Math.min(elapsed, 180);
    }
    pos += (offsetMs || 0) / 1000;
    if (media.duration && media.duration > 0) {
      pos = clamp(pos, 0, media.duration);
    }
    return Math.max(0, pos);
  }

  function getLyricState(lyrics, media, offsetMs) {
    if (!lyrics || !lyrics.found || !lyrics.synced || !lyrics.lines || lyrics.lines.length === 0) {
      return null;
    }
    const t = getEstimatedPosition(media, offsetMs);
    const lines = lyrics.lines;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= t) idx = i;
      else break;
    }
    if (idx < 0) {
      return {
        index: -1,
        prev: '',
        current: lines[0].text || '♪',
        next: lines[1] ? lines[1].text : '',
        progress: 0,
        waiting: true
      };
    }
    const cur = lines[idx];
    const next = lines[idx + 1];
    const prev = idx > 0 ? lines[idx - 1] : null;
    const span = next ? Math.max(0.4, next.time - cur.time) : 4.0;
    const progress = clamp((t - cur.time) / span, 0, 1);

    return {
      index: idx,
      prev: prev ? prev.text : '',
      current: cur.text || '♪',
      next: next ? next.text : '',
      progress,
      waiting: false
    };
  }

  // =========================================================================
  // CLOCK FORMATTING (TURKISH LOCALE)
  // =========================================================================

  const TR_DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
  const TR_MONTHS = [
    'Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran',
    'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'
  ];

  function getClockParts(use24h) {
    const now = new Date();
    let h = now.getHours();
    const ampm = h >= 12 ? 'ÖS' : 'ÖÖ';
    if (!use24h) {
      h = h % 12;
      if (h === 0) h = 12;
    }
    const hh = String(h).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const dateStr = `${TR_DAYS[now.getDay()]}, ${now.getDate()} ${TR_MONTHS[now.getMonth()]}`;
    return { now, hh, mm, ss, ampm, dateStr };
  }

  global.AuraEngine = {
    THEMES,
    clamp,
    lerp,
    rgbStr,
    extractPaletteFromImage,
    PaletteController,
    VisualizerRenderer,
    getEstimatedPosition,
    getLyricState,
    getClockParts
  };
})(window);

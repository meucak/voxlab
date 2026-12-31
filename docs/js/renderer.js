/**
 * High-performance layered Canvas 2D renderer — S11 Precision Oscilloscope aesthetic.
 *
 * Optimization principles:
 * - On-demand rendering ONLY (0% CPU/GPU when idle/paused).
 * - Heavy spectrogram heatmap is baked into an offscreen canvas ONCE per track/zoom change.
 * - Playhead, selection region, drag handles, and marker chips render on a lightweight overlay canvas.
 * - Authentic 10x8 Cartesian graticule with crisp sub-ticks and tabular monospace axis labels.
 */

const PALETTE = {
  bg: "#0D0D0F",
  gridMinor: "#1A1A1E",
  gridMajor: "#2A2A30",
  axisText: "#8E8E96",
  ch1: "#E59A24", // Amber LED — Pitch / Waveform
  ch2: "#F6F5F1", // Warm Ivory — Harmonics / Selection / Spectrum
  ch3: "#C24141", // Acoustic Crimson — Subharmonics (f0/2)
  ch4: "#B5A47A", // Warm Brass — Envelope / Clarity
  crimson: "#E05252",
  ink: "#ECECEF",
};

// S25 Piyano warm studio thermal colormap (obsidian -> deep crimson felt -> amber LED -> warm ivory)
const SPEC_LUT = new Uint8Array(256 * 3);
(() => {
  const stops = [
    [0.0, 13, 13, 15],
    [0.24, 42, 18, 20],
    [0.48, 125, 34, 34],
    [0.7, 198, 114, 28],
    [0.86, 229, 154, 36],
    [1.0, 246, 245, 241],
  ];
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const local = s1[0] > s0[0] ? (t - s0[0]) / (s1[0] - s0[0]) : 0;
    SPEC_LUT[i * 3] = Math.round(s0[1] + (s1[1] - s0[1]) * local);
    SPEC_LUT[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * local);
    SPEC_LUT[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * local);
  }
})();

export function sizeCanvas(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, dpr };
}

function drawGraticule(ctx, x, y, w, h, xDivs = 10, yDivs = 8) {
  ctx.save();
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(x, y, w, h);

  // Minor grid
  ctx.strokeStyle = PALETTE.gridMinor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < xDivs * 2; i++) {
    if (i % 2 === 0) continue;
    const gx = Math.round(x + (w * i) / (xDivs * 2)) + 0.5;
    ctx.moveTo(gx, y);
    ctx.lineTo(gx, y + h);
  }
  for (let j = 1; j < yDivs * 2; j++) {
    if (j % 2 === 0) continue;
    const gy = Math.round(y + (h * j) / (yDivs * 2)) + 0.5;
    ctx.moveTo(x, gy);
    ctx.lineTo(x + w, gy);
  }
  ctx.stroke();

  // Major grid
  ctx.strokeStyle = PALETTE.gridMajor;
  ctx.beginPath();
  for (let i = 1; i < xDivs; i++) {
    const gx = Math.round(x + (w * i) / xDivs) + 0.5;
    ctx.moveTo(gx, y);
    ctx.lineTo(gx, y + h);
  }
  for (let j = 1; j < yDivs; j++) {
    const gy = Math.round(y + (h * j) / yDivs) + 0.5;
    ctx.moveTo(x, gy);
    ctx.lineTo(x + w, gy);
  }
  ctx.stroke();
  ctx.restore();
}

export class ScopeRenderer {
  constructor(baseCanvas, overlayCanvas, spectrumCanvas) {
    this.baseCanvas = baseCanvas;
    this.overlayCanvas = overlayCanvas;
    this.spectrumCanvas = spectrumCanvas;

    this.specOffscreen = null;
    this.specKey = "";
    this.track = null;

    // Viewport state (time window in seconds)
    this.viewStart = 0;
    this.viewEnd = 10;

    // Padding for axis labels
    this.pad = { left: 54, right: 14, top: 24, bottom: 28 };
    this.waveHeightRatio = 0.28;
  }

  setTrack(track) {
    this.track = track;
    this.specOffscreen = null;
    this.specKey = "";
    this.viewStart = 0;
    this.viewEnd = Math.max(0.5, track ? track.meta.duration : 10);
    this.buildSpectrogramBitmap();
  }

  getPlotBounds(w, h) {
    const plotX = this.pad.left;
    const plotW = Math.max(10, w - this.pad.left - this.pad.right);
    const availH = Math.max(80, h - this.pad.top - this.pad.bottom - 10);
    const waveY = this.pad.top;
    const waveH = Math.max(54, Math.round(availH * this.waveHeightRatio));
    const specY = waveY + waveH + 10;
    const specH = Math.max(80, h - this.pad.bottom - specY);
    return { plotX, plotW, waveY, waveH, specY, specH };
  }

  timeToX(t, plotX, plotW) {
    const span = Math.max(0.05, this.viewEnd - this.viewStart);
    return plotX + ((t - this.viewStart) / span) * plotW;
  }

  xToTime(x, plotX, plotW) {
    const span = Math.max(0.05, this.viewEnd - this.viewStart);
    const frac = Math.max(0, Math.min(1, (x - plotX) / plotW));
    return this.viewStart + frac * span;
  }

  buildSpectrogramBitmap() {
    if (!this.track) return;
    const { data, rows, cols } = this.track.spectrogram;
    const key = `${rows}x${cols}`;
    if (this.specOffscreen && this.specKey === key) return;

    const off = document.createElement("canvas");
    off.width = Math.max(1, cols);
    off.height = Math.max(1, rows);
    const octx = off.getContext("2d");
    const img = octx.createImageData(off.width, off.height);
    const px = img.data;

    for (let c = 0; c < cols; c++) {
      const colBase = c * rows;
      for (let r = 0; r < rows; r++) {
        const val = data[colBase + r];
        const lutIdx = val * 3;
        const y = rows - 1 - r;
        const pIdx = (y * cols + c) * 4;
        px[pIdx] = SPEC_LUT[lutIdx];
        px[pIdx + 1] = SPEC_LUT[lutIdx + 1];
        px[pIdx + 2] = SPEC_LUT[lutIdx + 2];
        px[pIdx + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    this.specOffscreen = off;
    this.specKey = key;
  }

  /**
   * Render static base layer (graticule, waveform, spectrogram, pitch contour, axes).
   * Call ONLY when track, zoom, pan, toggles, or resize changes.
   */
  renderBase(options = {}) {
    const { ctx, w, h } = sizeCanvas(this.baseCanvas);
    const {
      showPitch = true,
      showHarmonicGrid = true,
      showSubGrid = true,
      showShr = false,
      pitchRefF0 = 0,
    } = options;

    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, w, h);

    const b = this.getPlotBounds(w, h);
    drawGraticule(ctx, b.plotX, b.waveY, b.plotW, b.waveH, 10, 4);
    drawGraticule(ctx, b.plotX, b.specY, b.plotW, b.specH, 10, 6);

    // Center zero line on waveform
    const midY = Math.round(b.waveY + b.waveH * 0.5) + 0.5;
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(b.plotX, midY);
    ctx.lineTo(b.plotX + b.plotW, midY);
    ctx.stroke();

    // Section labels
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = PALETTE.axisText;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    ctx.fillText("DALGA FORMU (GENLİK)", b.plotX + 4, b.waveY - 5);
    ctx.fillText("LOG SPEKTROGRAM (55 Hz – 10 kHz) + PERDE (f₀)", b.plotX + 4, b.specY - 3);

    if (!this.track) {
      ctx.font = '12px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = PALETTE.axisText;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "KAYIT AL, SES DOSYASI YÜKLE VEYA TEST SİNYALİ SEÇ",
        b.plotX + b.plotW * 0.5,
        b.specY + b.specH * 0.5
      );
      return;
    }

    const dur = this.track.meta.duration;
    const { mins, maxs, count } = this.track.waveform;

    // Draw Waveform (clipped to visible window)
    ctx.save();
    ctx.beginPath();
    ctx.rect(b.plotX, b.waveY, b.plotW, b.waveH);
    ctx.clip();

    const startFrac = Math.max(0, this.viewStart / dur);
    const endFrac = Math.min(1, this.viewEnd / dur);
    const i0 = Math.max(0, Math.floor(startFrac * count));
    const i1 = Math.min(count - 1, Math.ceil(endFrac * count));

    ctx.strokeStyle = PALETTE.ch1;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const halfH = b.waveH * 0.46;
    for (let px = 0; px < b.plotW; px++) {
      const t0 = this.xToTime(b.plotX + px, b.plotX, b.plotW);
      const t1 = this.xToTime(b.plotX + px + 1, b.plotX, b.plotW);
      const b0 = Math.max(i0, Math.floor((t0 / dur) * count));
      const b1 = Math.min(i1, Math.max(b0, Math.ceil((t1 / dur) * count)));
      let mn = 0;
      let mx = 0;
      for (let j = b0; j <= b1; j++) {
        if (mins[j] < mn) mn = mins[j];
        if (maxs[j] > mx) mx = maxs[j];
      }
      const x = b.plotX + px + 0.5;
      ctx.moveTo(x, midY - mx * halfH);
      ctx.lineTo(x, midY - mn * halfH);
    }
    ctx.stroke();

    // Clipping markers on waveform
    if (this.track.meta.globalClipCount > 0) {
      ctx.fillStyle = PALETTE.crimson;
      for (let j = i0; j <= i1; j++) {
        if (Math.abs(mins[j]) >= 0.99 || Math.abs(maxs[j]) >= 0.99) {
          const t = (j / count) * dur;
          const x = this.timeToX(t, b.plotX, b.plotW);
          ctx.fillRect(x, b.waveY, 2, 4);
        }
      }
    }
    ctx.restore();

    // Draw Spectrogram slice from cached offscreen bitmap
    ctx.save();
    ctx.beginPath();
    ctx.rect(b.plotX, b.specY, b.plotW, b.specH);
    ctx.clip();

    const { cols, rows, minHz, maxHz } = this.track.spectrogram;
    const logRatio = Math.log(maxHz / minHz);
    const freqToY = (hz) => {
      if (hz <= 0) return -100;
      const frac = Math.log(hz / minHz) / logRatio;
      return b.specY + b.specH - frac * b.specH;
    };

    if (this.specOffscreen) {
      const sx = Math.max(0, (this.viewStart / dur) * cols);
      const sw = Math.max(1, ((this.viewEnd - this.viewStart) / dur) * cols);
      ctx.imageSmoothingEnabled = true;
      ctx.globalAlpha = 0.92;
      ctx.drawImage(this.specOffscreen, sx, 0, sw, rows, b.plotX, b.specY, b.plotW, b.specH);
      ctx.globalAlpha = 1;
    }

    // Optional subtle frequency grid lines
    const freqTicks = [100, 200, 400, 800, 1500, 3000, 6000];
    ctx.strokeStyle = "rgba(226, 232, 240, 0.09)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const f of freqTicks) {
      if (f > maxHz || f < minHz) continue;
      const y = Math.round(freqToY(f)) + 0.5;
      ctx.moveTo(b.plotX, y);
      ctx.lineTo(b.plotX + b.plotW, y);
    }
    ctx.stroke();

    // Singer's Formant band marker (2.5 - 3.5 kHz)
    const sfTop = freqToY(3500);
    const sfBot = freqToY(2500);
    ctx.fillStyle = "rgba(229, 154, 36, 0.08)";
    ctx.fillRect(b.plotX, sfTop, b.plotW, sfBot - sfTop);

    // Optional Harmonic & Subharmonic reference lines for selected pitchRefF0
    if (pitchRefF0 > 50 && (showHarmonicGrid || showSubGrid)) {
      ctx.setLineDash([4, 4]);
      if (showHarmonicGrid) {
        ctx.strokeStyle = "rgba(246, 245, 241, 0.42)";
        ctx.lineWidth = 1;
        for (let k = 1; k <= 8; k++) {
          const f = k * pitchRefF0;
          if (f > maxHz) break;
          const y = Math.round(freqToY(f)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(b.plotX, y);
          ctx.lineTo(b.plotX + b.plotW, y);
          ctx.stroke();
        }
      }
      if (showSubGrid) {
        ctx.strokeStyle = "rgba(194, 65, 65, 0.65)";
        ctx.lineWidth = 1;
        for (let k = 1; k <= 6; k++) {
          const f = (k - 0.5) * pitchRefF0;
          if (f < minHz || f > maxHz) continue;
          const y = Math.round(freqToY(f)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(b.plotX, y);
          ctx.lineTo(b.plotX + b.plotW, y);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
    }

    // Optional SHR intensity ribbon along bottom of spectrogram
    if (showShr && this.track.shrArray) {
      ctx.strokeStyle = PALETTE.ch3;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const { timeArray, shrArray } = this.track;
      let started = false;
      for (let i = 0; i < timeArray.length; i++) {
        const t = timeArray[i];
        if (t < this.viewStart || t > this.viewEnd) continue;
        const x = this.timeToX(t, b.plotX, b.plotW);
        const y = b.specY + b.specH - Math.min(1, shrArray[i]) * (b.specH * 0.35);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // Pitch Contour (f0) overlay in CH1 Yellow
    if (showPitch && this.track.f0Array) {
      const { timeArray, f0Array } = this.track;
      ctx.strokeStyle = PALETTE.ch1;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.beginPath();
      let penDown = false;
      let prevT = -999;
      let prevF = 0;
      for (let i = 0; i < timeArray.length; i++) {
        const t = timeArray[i];
        const f = f0Array[i];
        if (t < this.viewStart - 0.1 || t > this.viewEnd + 0.1) continue;
        if (f <= 0 || f < minHz || f > maxHz) {
          penDown = false;
          continue;
        }
        const x = this.timeToX(t, b.plotX, b.plotW);
        const y = freqToY(f);
        const bigJump = penDown && Math.abs(Math.log2(f / prevF)) > 0.35;
        if (!penDown || t - prevT > 0.12 || bigJump) {
          ctx.moveTo(x, y);
          penDown = true;
        } else {
          ctx.lineTo(x, y);
        }
        prevT = t;
        prevF = f;
      }
      ctx.stroke();
    }

    ctx.restore();

    // Axis labels (Amplitude, Frequency, Time)
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = PALETTE.axisText;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText("+1.0", b.plotX - 7, b.waveY + 8);
    ctx.fillText("0.0", b.plotX - 7, midY);
    ctx.fillText("-1.0", b.plotX - 7, b.waveY + b.waveH - 8);

    for (const f of freqTicks) {
      if (f > maxHz || f < minHz) continue;
      const y = freqToY(f);
      ctx.fillText(f >= 1000 ? `${(f / 1000).toFixed(f % 1000 ? 1 : 0)}k` : `${f}`, b.plotX - 7, y);
    }

    // Time ticks
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const span = this.viewEnd - this.viewStart;
    const xDivs = Math.max(4, Math.min(10, Math.floor(b.plotW / 86)));
    for (let i = 0; i <= xDivs; i++) {
      const t = this.viewStart + (span * i) / xDivs;
      const x = b.plotX + (b.plotW * i) / xDivs;
      ctx.fillText(`${t.toFixed(span < 3 ? 2 : 1)}s`, x, b.specY + b.specH + 7);
    }

    // Crisp outer borders
    ctx.strokeStyle = "#34343A";
    ctx.lineWidth = 1;
    ctx.strokeRect(b.plotX + 0.5, b.waveY + 0.5, b.plotW - 1, b.waveH - 1);
    ctx.strokeRect(b.plotX + 0.5, b.specY + 0.5, b.plotW - 1, b.specH - 1);
  }

  /**
   * Render dynamic lightweight overlay (selection box, handles, markers, playhead, hover cursor).
   */
  renderOverlay(state) {
    const { ctx, w, h } = sizeCanvas(this.overlayCanvas);
    ctx.clearRect(0, 0, w, h);

    if (!this.track) return;
    const b = this.getPlotBounds(w, h);
    const totalY = b.waveY;
    const totalH = b.specY + b.specH - b.waveY;

    const { selStart, selEnd, markers = [], playhead = 0, hoverTime = null } = state;

    ctx.save();
    ctx.beginPath();
    ctx.rect(b.plotX, totalY, b.plotW, totalH);
    ctx.clip();

    // Saved markers (subtle tinted bands + tag labels)
    for (const m of markers) {
      const x0 = this.timeToX(m.tStart, b.plotX, b.plotW);
      const x1 = this.timeToX(m.tEnd, b.plotX, b.plotW);
      if (x1 < b.plotX || x0 > b.plotX + b.plotW) continue;
      const col =
        m.role === "baseline"
          ? "181, 164, 122"
          : m.role === "post"
          ? "224, 82, 82"
          : m.role === "chest"
          ? "229, 154, 36"
          : m.role === "head"
          ? "194, 65, 65"
          : "142, 142, 150";
      ctx.fillStyle = `rgba(${col}, 0.11)`;
      ctx.fillRect(x0, b.waveY, Math.max(2, x1 - x0), b.waveH);
      ctx.strokeStyle = `rgba(${col}, 0.65)`;
      ctx.lineWidth = 1;
      ctx.strokeRect(x0 + 0.5, b.waveY + 0.5, Math.max(2, x1 - x0) - 1, 14);
      ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = `rgb(${col})`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const label = m.label.slice(0, 14);
      if (x1 - x0 > 24) {
        ctx.fillText(label, Math.max(b.plotX + 2, x0 + 3), b.waveY + 8);
      }
    }

    // Active Selection Region
    if (selEnd > selStart + 0.01) {
      const sx0 = this.timeToX(selStart, b.plotX, b.plotW);
      const sx1 = this.timeToX(selEnd, b.plotX, b.plotW);
      const sw = Math.max(2, sx1 - sx0);

      ctx.fillStyle = "rgba(229, 154, 36, 0.14)";
      ctx.fillRect(sx0, b.waveY, sw, b.waveH);
      ctx.fillStyle = "rgba(229, 154, 36, 0.08)";
      ctx.fillRect(sx0, b.specY, sw, b.specH);

      // Edge handle bars
      ctx.strokeStyle = PALETTE.ch1;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sx0, totalY);
      ctx.lineTo(sx0, totalY + totalH);
      ctx.moveTo(sx1, totalY);
      ctx.lineTo(sx1, totalY + totalH);
      ctx.stroke();

      // Tactile grip tabs at top of handles
      ctx.fillStyle = PALETTE.ch1;
      ctx.fillRect(sx0 - 4, b.waveY, 8, 13);
      ctx.fillRect(sx1 - 4, b.waveY, 8, 13);

      // Delta readout badge
      const dt = selEnd - selStart;
      const badgeText = `${selStart.toFixed(2)}s → ${selEnd.toFixed(2)}s  (Δ${dt.toFixed(2)}s)`;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const tw = ctx.measureText(badgeText).width + 12;
      const bx = Math.max(b.plotX + 2, Math.min(b.plotX + b.plotW - tw - 2, (sx0 + sx1 - tw) * 0.5));
      ctx.fillStyle = "rgba(20, 20, 22, 0.92)";
      ctx.fillRect(bx, b.specY + 5, tw, 20);
      ctx.strokeStyle = PALETTE.ch1;
      ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, b.specY + 5.5, tw - 1, 19);
      ctx.fillStyle = PALETTE.ch1;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(badgeText, bx + 6, b.specY + 15);
    }

    // Hover crosshair
    if (hoverTime !== null && hoverTime >= this.viewStart && hoverTime <= this.viewEnd) {
      const hx = Math.round(this.timeToX(hoverTime, b.plotX, b.plotW)) + 0.5;
      ctx.strokeStyle = "rgba(226, 232, 240, 0.25)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, totalY);
      ctx.lineTo(hx, totalY + totalH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Playhead cursor
    if (playhead >= this.viewStart && playhead <= this.viewEnd) {
      const px = Math.round(this.timeToX(playhead, b.plotX, b.plotW)) + 0.5;
      ctx.strokeStyle = PALETTE.ink;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, totalY);
      ctx.lineTo(px, totalY + totalH);
      ctx.stroke();

      ctx.fillStyle = PALETTE.ink;
      ctx.beginPath();
      ctx.moveTo(px - 5, totalY);
      ctx.lineTo(px + 5, totalY);
      ctx.lineTo(px, totalY + 7);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }

  /**
   * Render live recording oscilloscope trace + level bar + sample count HUD while recording.
   */
  renderLiveMic(ring, ringPos, peak, clip, totalSamples = 0, sampleRate = 48000) {
    const { ctx, w, h } = sizeCanvas(this.baseCanvas);
    const { ctx: octx } = sizeCanvas(this.overlayCanvas);
    octx.clearRect(0, 0, w, h);

    drawGraticule(ctx, 0, 0, w, h, 10, 8);
    const midY = h * 0.5;

    ctx.strokeStyle = clip ? PALETTE.crimson : PALETTE.ch1;
    ctx.lineWidth = 2;
    ctx.beginPath();
    const len = ring.length;
    const step = len / w;
    for (let x = 0; x < w; x++) {
      const idx = (ringPos + Math.floor(x * step)) & (len - 1);
      const y = midY - ring[idx] * (h * 0.4);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    const db = 20 * Math.log10(Math.max(peak, 1e-5));
    const meterW = Math.min(240, w - 32);
    const meterFrac = Math.max(0, Math.min(1, (db + 60) / 60));
    ctx.fillStyle = "#18181B";
    ctx.fillRect(16, h - 26, meterW, 10);
    ctx.fillStyle = clip ? PALETTE.crimson : db > -6 ? PALETTE.ch1 : "#B5A47A";
    ctx.fillRect(16, h - 26, meterW * meterFrac, 10);
    ctx.strokeStyle = "#34343A";
    ctx.strokeRect(16.5, h - 25.5, meterW - 1, 9);

    ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = clip ? PALETTE.crimson : PALETTE.ch1;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const sec = sampleRate > 0 ? totalSamples / sampleRate : 0;
    ctx.fillText(
      `● CANLI KAYIT  ·  ${sec.toFixed(1)}s  ·  ${(totalSamples / 1000).toFixed(0)}k örnek  ·  ${db.toFixed(1)} dBFS${clip ? "  [CLIP!]" : ""}`,
      16,
      14
    );
  }

  /**
   * Render high-res Harmonic & Subharmonic Spectrum Slice view.
   * Marks H1..H8 (ivory/amber), subharmonics 0.5/1.5/2.5*f0 (crimson), cepstral envelope (brass),
   * and Singer's Formant band (2.5-3.5 kHz).
   */
  renderSpectrum(slice, showSub = true) {
    const { ctx, w, h } = sizeCanvas(this.spectrumCanvas);
    const padL = 48,
      padR = 14,
      padT = 24,
      padB = 26;
    const pw = Math.max(10, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, w, h);
    drawGraticule(ctx, padL, padT, pw, ph, 10, 5);

    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = PALETTE.axisText;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    ctx.fillText("HARMONİK / SUBHARMONİK SPEKTRUM (dB · LOG FREKANS)", padL + 4, padT - 5);

    if (!slice || !slice.db || slice.db.length < 4) {
      ctx.font = '11px "JetBrains Mono", ui-monospace, monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Aralık seçildiğinde harmonik analizi burada görünür", padL + pw / 2, padT + ph / 2);
      return;
    }

    const minHz = 45;
    const maxHz = Math.min(5500, slice.maxHz);
    const logR = Math.log(maxHz / minHz);
    const minDb = -90;
    const maxDb = -5;

    const hzToX = (hz) => padL + (Math.log(Math.max(minHz, hz) / minHz) / logR) * pw;
    const dbToY = (db) => {
      const n = Math.max(0, Math.min(1, (db - minDb) / (maxDb - minDb)));
      return padT + ph - n * ph;
    };

    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, pw, ph);
    ctx.clip();

    // Singer's Formant highlight (2.5 - 3.5 kHz)
    const sf0 = hzToX(2500);
    const sf1 = hzToX(3500);
    ctx.fillStyle = "rgba(229, 154, 36, 0.11)";
    ctx.fillRect(sf0, padT, sf1 - sf0, ph);
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = "rgba(229, 154, 36, 0.85)";
    ctx.textAlign = "center";
    ctx.fillText("TWANG", (sf0 + sf1) * 0.5, padT + 12);

    // Harmonic / subharmonic vertical guides
    if (slice.f0 && slice.f0 > 50) {
      if (showSub) {
        ctx.strokeStyle = "rgba(194, 65, 65, 0.65)";
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        for (let k = 1; k <= 6; k++) {
          const f = (k - 0.5) * slice.f0;
          if (f < minHz || f > maxHz) continue;
          const x = Math.round(hzToX(f)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, padT);
          ctx.lineTo(x, padT + ph);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      ctx.strokeStyle = "rgba(246, 245, 241, 0.28)";
      ctx.lineWidth = 1;
      for (let k = 1; k <= 8; k++) {
        const f = k * slice.f0;
        if (f > maxHz) break;
        const x = Math.round(hzToX(f)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + ph);
        ctx.stroke();
        ctx.fillStyle = k <= 2 ? PALETTE.ch1 : PALETTE.ch2;
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textAlign = "center";
        ctx.fillText(`H${k}`, x, padT + ph - 9);
      }
    }

    // Spectrum trace
    ctx.strokeStyle = PALETTE.ch2;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    for (let k = 1; k < slice.db.length; k++) {
      const f = k * slice.binHz;
      if (f < minHz) continue;
      if (f > maxHz) break;
      const x = hzToX(f);
      const y = dbToY(slice.db[k]);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // Smooth cepstral envelope overlay (Warm Brass)
    if (slice.envDb) {
      ctx.strokeStyle = "rgba(229, 154, 36, 0.72)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      started = false;
      for (let k = 1; k < slice.envDb.length; k++) {
        const f = k * slice.binHz;
        if (f < minHz) continue;
        if (f > maxHz) break;
        const x = hzToX(f);
        const y = dbToY(slice.envDb[k]);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    ctx.restore();

    // Axis ticks
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = PALETTE.axisText;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const db of [-15, -35, -55, -75]) {
      ctx.fillText(`${db}`, padL - 6, dbToY(db));
    }

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const f of [60, 120, 250, 500, 1000, 2000, 4000]) {
      if (f > maxHz) continue;
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, hzToX(f), padT + ph + 6);
    }

    ctx.strokeStyle = "#34343A";
    ctx.lineWidth = 1;
    ctx.strokeRect(padL + 0.5, padT + 0.5, pw - 1, ph - 1);
  }
}

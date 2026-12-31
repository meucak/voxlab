/**
 * High-level vocal analyzer:
 * - Builds peak mipmap for instant zoomable waveform rendering
 * - Computes full-track frame features (pitch, RMS, HNR, CPP, H1*-H2*, SHR, aperiodicity, spectrogram matrix)
 * - Aggregates any selected time region [tStart, tEnd] accurately
 * - Computes high-res average spectrum slice for the Harmonic/Subharmonic Inspector
 */

import {
  computeCepstrumAndEnvelope,
  computeMagnitudeSpectrum,
  getWindow,
  magToDb,
} from "./fft.js";
import {
  computeJitterShimmer,
  computeLowFreqModulationRatio,
  computeVibrato,
  extractFrameFeatures,
} from "./features.js";
import { createYinScratch, detectPitchYIN, hzToNoteInfo, smoothPitchContour } from "./pitch.js";

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(s.length - 1, Math.floor(p * (s.length - 1))));
  return s[idx];
}

export function buildWaveformPeaks(samples, numBuckets = 2400) {
  const n = samples.length;
  const count = Math.min(numBuckets, Math.max(1, n));
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const block = n / count;

  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * block);
    const end = Math.min(n, Math.floor((i + 1) * block));
    let mn = 0;
    let mx = 0;
    if (start < end) {
      mn = samples[start];
      mx = samples[start];
      for (let j = start + 1; j < end; j++) {
        const v = samples[j];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    }
    mins[i] = mn;
    maxs[i] = mx;
  }

  return { mins, maxs, count };
}

/**
 * Downsample mono audio to ~24 kHz for fast yet full-spectrum (0..12 kHz) vocal analysis.
 */
export function maybeDownsample(samples, sampleRate, targetMaxRate = 24000) {
  if (sampleRate <= targetMaxRate * 1.15) {
    return { samples, sampleRate };
  }
  const factor = Math.floor(sampleRate / targetMaxRate);
  if (factor <= 1) return { samples, sampleRate };

  const newRate = sampleRate / factor;
  const newLen = Math.floor(samples.length / factor);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    let sum = 0;
    const base = i * factor;
    for (let j = 0; j < factor; j++) sum += samples[base + j];
    out[i] = sum / factor;
  }
  return { samples: out, sampleRate: newRate };
}

/**
 * Run complete acoustic analysis on a mono Float32Array.
 * Produces compact typed arrays for zero-lag canvas rendering + region aggregation.
 */
export function analyzeTrack(rawSamples, origSampleRate, onProgress = null) {
  const duration = rawSamples.length / origSampleRate;
  const waveform = buildWaveformPeaks(rawSamples, 3200);

  // Check clipping on the original untouched samples!
  let totalClips = 0;
  let globalPeak = 0;
  for (let i = 0; i < rawSamples.length; i++) {
    const a = Math.abs(rawSamples[i]);
    if (a > globalPeak) globalPeak = a;
    if (a >= 0.99) totalClips++;
  }

  const { samples, sampleRate } = maybeDownsample(rawSamples, origSampleRate, 24000);

  const fftSize = 2048;
  const half = fftSize >> 1;
  // Adaptive hop size keeps total frames reasonable even on long songs (~max 4500 frames)
  const targetHopSec = Math.max(0.015, Math.min(0.05, duration / 2400));
  const hopSize = Math.max(256, Math.round(sampleRate * targetHopSec));
  const frameRateHz = sampleRate / hopSize;
  const yinWindow = 1024;
  const numFrames = Math.max(1, Math.floor((samples.length - fftSize) / hopSize) + 1);

  const winObj = getWindow("hann", fftSize);
  const realBuf = new Float32Array(fftSize);
  const imagBuf = new Float32Array(fftSize);
  const magBuf = new Float32Array(half + 1);
  const magDbBuf = new Float32Array(half + 1);
  const cReal = new Float32Array(fftSize);
  const cImag = new Float32Array(fftSize);
  const cepsBuf = new Float32Array(half + 1);
  const envDbBuf = new Float32Array(half + 1);
  const yinScratch = createYinScratch(yinWindow);

  // Compact spectrogram matrix: 192 log-frequency rows (55 Hz .. 10000 Hz) x numFrames cols (Uint8Array 0..255 dB)
  const specRows = 192;
  const specMinHz = 55;
  const specMaxHz = Math.min(10000, sampleRate * 0.48);
  const specLogRatio = Math.log(specMaxHz / specMinHz);
  const binHz = sampleRate / fftSize;
  const specData = new Uint8Array(specRows * numFrames);

  // Precompute spectrogram row bin ranges
  const rowLoBin = new Int32Array(specRows);
  const rowHiBin = new Int32Array(specRows);
  for (let r = 0; r < specRows; r++) {
    const f0 = specMinHz * Math.exp((r / specRows) * specLogRatio);
    const f1 = specMinHz * Math.exp(((r + 1) / specRows) * specLogRatio);
    const b0 = Math.max(1, Math.floor(f0 / binHz));
    const b1 = Math.min(half, Math.max(b0, Math.ceil(f1 / binHz)));
    rowLoBin[r] = b0;
    rowHiBin[r] = b1;
  }

  const frames = new Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    const tCenter = (offset + fftSize * 0.5) / sampleRate;

    // Frame RMS, peak, clip
    let sumSq = 0;
    let peak = 0;
    let clips = 0;
    const end = Math.min(samples.length, offset + fftSize);
    const len = end - offset;
    for (let i = offset; i < end; i++) {
      const v = samples[i];
      const a = Math.abs(v);
      sumSq += v * v;
      if (a > peak) peak = a;
      if (a >= 0.99) clips++;
    }
    const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;
    const rmsDb = 20 * Math.log10(Math.max(rms, 1e-6));

    // Pitch (skip if essentially silent)
    let pitchRes = { f0: 0, confidence: 0, aperiodicity: 1, hnrDb: -10 };
    if (rmsDb > -56) {
      const yinStart = Math.min(
        Math.max(0, offset + ((fftSize - yinWindow) >> 1)),
        Math.max(0, samples.length - yinWindow)
      );
      pitchRes = detectPitchYIN(samples, yinStart, sampleRate, yinScratch);
    }

    // FFT magnitude spectrum
    const frameSlice =
      len === fftSize ? samples.subarray(offset, end) : samples.subarray(offset, end);
    computeMagnitudeSpectrum(frameSlice, winObj, realBuf, imagBuf, magBuf);
    for (let k = 0; k <= half; k++) {
      magDbBuf[k] = magToDb(magBuf[k], -110);
    }

    // Fill compact spectrogram column (Uint8 mapped -95 dB .. -10 dB)
    const colBase = f * specRows;
    for (let r = 0; r < specRows; r++) {
      let mx = magDbBuf[rowLoBin[r]];
      for (let b = rowLoBin[r] + 1; b <= rowHiBin[r]; b++) {
        if (magDbBuf[b] > mx) mx = magDbBuf[b];
      }
      const norm = Math.max(0, Math.min(1, (mx + 95) / 85));
      specData[colBase + r] = Math.round(norm * 255);
    }

    // Pitch-adaptive cepstral lifter cutoff (stays smooth even for high head voice!)
    const f0ForLift = pitchRes.confidence >= 0.35 && pitchRes.f0 > 0 ? pitchRes.f0 : 0;
    const lifterCut = f0ForLift > 0
      ? Math.min(0.0019 * sampleRate, sampleRate / (1.35 * f0ForLift))
      : 0;

    computeCepstrumAndEnvelope(
      magBuf,
      cReal,
      cImag,
      cepsBuf,
      lifterCut,
      lifterCut > 0 ? envDbBuf : null
    );

    const feat = extractFrameFeatures(
      magBuf,
      magDbBuf,
      lifterCut > 0 ? envDbBuf : null,
      cepsBuf,
      f0ForLift,
      sampleRate,
      fftSize
    );

    frames[f] = {
      t: tCenter,
      rms,
      rmsDb,
      peak,
      clipRatio: len > 0 ? clips / len : 0,
      f0: pitchRes.f0,
      confidence: pitchRes.confidence,
      hnrDb: pitchRes.hnrDb,
      ...feat,
    };

    if (onProgress && (f % 40 === 0 || f === numFrames - 1)) {
      onProgress((f + 1) / numFrames);
    }
  }

  // Smooth single-frame octave jumps
  const smoothedF0 = smoothPitchContour(frames, 0.4);
  const f0Array = new Float32Array(numFrames);
  const timeArray = new Float32Array(numFrames);
  const rmsDbArray = new Float32Array(numFrames);
  const shrArray = new Float32Array(numFrames);
  const hnrArray = new Float32Array(numFrames);

  for (let i = 0; i < numFrames; i++) {
    frames[i].f0Smooth = smoothedF0[i];
    f0Array[i] = smoothedF0[i];
    timeArray[i] = frames[i].t;
    rmsDbArray[i] = frames[i].rmsDb;
    shrArray[i] = frames[i].shr;
    hnrArray[i] = frames[i].hnrDb;
  }

  return {
    duration,
    origSampleRate,
    sampleRate,
    frameRateHz,
    hopSize,
    fftSize,
    numFrames,
    globalPeak,
    globalClipCount: totalClips,
    globalClipRatio: rawSamples.length > 0 ? totalClips / rawSamples.length : 0,
    waveform,
    spectrogram: {
      data: specData,
      rows: specRows,
      cols: numFrames,
      minHz: specMinHz,
      maxHz: specMaxHz,
    },
    timeArray,
    f0Array,
    rmsDbArray,
    shrArray,
    hnrArray,
    frames,
  };
}

/**
 * Aggregate rich acoustic statistics for a selected time region [tStart, tEnd].
 */
export function aggregateRegion(analysis, rawSamples, tStart, tEnd) {
  const s = Math.max(0, Math.min(analysis.duration, tStart));
  const e = Math.max(s, Math.min(analysis.duration, tEnd));
  const dur = e - s;

  const activeIndices = [];
  const pitchedIndices = [];
  const voicedIndices = [];

  for (let i = 0; i < analysis.numFrames; i++) {
    const f = analysis.frames[i];
    if (f.t >= s && f.t <= e) {
      activeIndices.push(i);
      if (f.rmsDb > -48) {
        if (f.f0Smooth > 0 && f.confidence >= 0.35) pitchedIndices.push(i);
        if (f.f0Smooth > 0 && f.confidence >= 0.55) voicedIndices.push(i);
      }
    }
  }

  // Fallback to closest frame if selection is ultra-narrow
  if (!activeIndices.length && analysis.numFrames > 0) {
    let best = 0;
    let bestD = Infinity;
    const mid = 0.5 * (s + e);
    for (let i = 0; i < analysis.numFrames; i++) {
      const d = Math.abs(analysis.frames[i].t - mid);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    activeIndices.push(best);
  }

  // Measure clipping directly on raw samples inside [s, e]
  const rawStart = Math.max(0, Math.floor(s * analysis.origSampleRate));
  const rawEnd = Math.min(rawSamples.length, Math.ceil(e * analysis.origSampleRate));
  let sumSq = 0;
  let peak = 0;
  let clipCount = 0;
  const rawLen = Math.max(0, rawEnd - rawStart);
  for (let i = rawStart; i < rawEnd; i++) {
    const v = rawSamples[i];
    const a = Math.abs(v);
    sumSq += v * v;
    if (a > peak) peak = a;
    if (a >= 0.99) clipCount++;
  }
  const rms = rawLen > 0 ? Math.sqrt(sumSq / rawLen) : 0;
  const rmsDb = 20 * Math.log10(Math.max(rms, 1e-6));
  const peakDb = 20 * Math.log10(Math.max(peak, 1e-6));
  const clipRatio = rawLen > 0 ? clipCount / rawLen : 0;

  // Low-frequency amplitude modulation (false cord rumble detector)
  const lfModRatio = computeLowFreqModulationRatio(
    rawSamples,
    rawStart,
    rawEnd,
    analysis.origSampleRate
  );

  // Pick frames for harmonic metrics: prefer voiced/pitched; if extreme/unvoiced, fall back to active loud frames
  const loudIndices = activeIndices.filter((i) => analysis.frames[i].rmsDb > -48);
  const pool =
    pitchedIndices.length >= 2
      ? pitchedIndices
      : loudIndices.length
      ? loudIndices
      : activeIndices;

  const collect = (fn) => {
    const out = [];
    for (const i of pool) {
      const v = fn(analysis.frames[i]);
      if (v !== null && v !== undefined && Number.isFinite(v)) out.push(v);
    }
    return out;
  };

  const f0Vals = pitchedIndices.map((i) => analysis.frames[i].f0Smooth);
  const medianF0 = median(f0Vals);
  const minF0 = f0Vals.length ? Math.min(...f0Vals) : null;
  const maxF0 = f0Vals.length ? Math.max(...f0Vals) : null;
  const noteInfo = hzToNoteInfo(medianF0);

  let pitchStdCents = null;
  if (f0Vals.length >= 3 && medianF0 > 0) {
    let varSum = 0;
    for (const v of f0Vals) {
      const c = 1200 * Math.log2(v / medianF0);
      varSum += c * c;
    }
    pitchStdCents = Math.sqrt(varSum / f0Vals.length);
  }

  // Note histogram (pitch classes)
  const noteCounts = new Map();
  for (const f0 of f0Vals) {
    const n = hzToNoteInfo(f0);
    if (n.name !== "—") {
      noteCounts.set(n.name, (noteCounts.get(n.name) || 0) + 1);
    }
  }
  const topNotes = Array.from(noteCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([note, count]) => ({
      note,
      pct: f0Vals.length ? Math.round((count / f0Vals.length) * 100) : 0,
    }));

  // Vibrato on active frames
  const activeF0 = activeIndices.map((i) => analysis.frames[i].f0Smooth || 0);
  const vibrato = computeVibrato(activeF0, analysis.frameRateHz);

  // Jitter & Shimmer on steady voiced frames
  const js = computeJitterShimmer(analysis.frames, voicedIndices.length ? voicedIndices : pitchedIndices);

  const ap0 = median(collect((f) => f.aperiodicity[0]));
  const ap1 = median(collect((f) => f.aperiodicity[1]));
  const ap2 = median(collect((f) => f.aperiodicity[2]));
  const ap3 = median(collect((f) => f.aperiodicity[3]));

  // Upper quartile for SHR & subContrast catches intermittent fry/subharmonic bursts clearly
  const shrVals = collect((f) => f.shr);
  const subCVals = collect((f) => f.subContrastDb);
  const shrMed = shrVals.length ? percentile(shrVals, 0.65) : 0;
  const subCMed = subCVals.length ? percentile(subCVals, 0.65) : 0;

  return {
    tStart: s,
    tEnd: e,
    duration: dur,
    rmsDb,
    peakDb,
    clipCount,
    clipRatio,
    voicedFraction: activeIndices.length ? voicedIndices.length / activeIndices.length : 0,
    pitchedFraction: activeIndices.length ? pitchedIndices.length / activeIndices.length : 0,
    medianF0,
    minF0,
    maxF0,
    noteName: noteInfo.name,
    cents: noteInfo.cents,
    pitchStdCents,
    topNotes,
    vibrato,
    h1h2Raw: median(collect((f) => f.h1h2Raw)),
    h1h2Corr: median(collect((f) => f.h1h2Corr)),
    h1a3: median(collect((f) => f.h1a3)),
    spectralTilt: median(collect((f) => f.spectralTilt)),
    twangDb: median(collect((f) => f.twangDb)),
    presenceDb: median(collect((f) => f.presenceDb)),
    airRatioDb: median(collect((f) => f.airRatioDb)),
    centroidHz: median(collect((f) => f.centroidHz)),
    flatness: median(collect((f) => f.flatness)),
    hnrDb: median(collect((f) => f.hnrDb)),
    cppDb: median(collect((f) => f.cppDb)),
    shr: shrMed,
    subContrastDb: subCMed,
    aperiodicity: [ap0 ?? 0.5, ap1 ?? 0.5, ap2 ?? 0.5, ap3 ?? 0.5],
    lfModRatio: lfModRatio,
    jitterPct: js.jitterPct,
    shimmerPct: js.shimmerPct,
    jsPairs: js.pairs,
  };
}

/**
 * Compute averaged high-resolution magnitude spectrum slice (in dB) for [tStart, tEnd].
 * Used by the Harmonic & Subharmonic Spectrum Inspector view.
 */
export function computeSpectrumSlice(rawSamples, origSampleRate, tStart, tEnd, f0Hint = 0) {
  const { samples, sampleRate } = maybeDownsample(rawSamples, origSampleRate, 24000);
  const fftSize = 4096;
  const half = fftSize >> 1;
  const winObj = getWindow("blackman-harris", fftSize);
  const realBuf = new Float32Array(fftSize);
  const imagBuf = new Float32Array(fftSize);
  const magBuf = new Float32Array(half + 1);
  const sumPower = new Float64Array(half + 1);

  const sIdx = Math.max(0, Math.floor(tStart * sampleRate));
  const eIdx = Math.min(samples.length, Math.ceil(tEnd * sampleRate));
  const len = eIdx - sIdx;
  const step = Math.max(512, Math.floor(fftSize / 2));

  let frames = 0;
  if (len <= fftSize) {
    const start = Math.max(0, Math.min(samples.length - fftSize, Math.floor((sIdx + eIdx - fftSize) * 0.5)));
    computeMagnitudeSpectrum(
      samples.subarray(start, Math.min(samples.length, start + fftSize)),
      winObj,
      realBuf,
      imagBuf,
      magBuf
    );
    for (let k = 0; k <= half; k++) sumPower[k] += magBuf[k] * magBuf[k];
    frames = 1;
  } else {
    const maxFrames = 32;
    const effStep = Math.max(step, Math.floor((len - fftSize) / maxFrames));
    for (let pos = sIdx; pos + fftSize <= eIdx && frames < maxFrames; pos += effStep) {
      computeMagnitudeSpectrum(samples.subarray(pos, pos + fftSize), winObj, realBuf, imagBuf, magBuf);
      for (let k = 0; k <= half; k++) sumPower[k] += magBuf[k] * magBuf[k];
      frames++;
    }
  }

  const maxDispHz = Math.min(6000, sampleRate * 0.48);
  const binHz = sampleRate / fftSize;
  const numBins = Math.min(half + 1, Math.ceil(maxDispHz / binHz));
  const db = new Float32Array(numBins);

  for (let k = 0; k < numBins; k++) {
    const rmsMag = Math.sqrt(sumPower[k] / Math.max(1, frames));
    db[k] = magToDb(rmsMag, -100);
  }

  // Compute smooth cepstral envelope for visual comparison on the spectrum slice
  const avgMag = new Float32Array(half + 1);
  for (let k = 0; k <= half; k++) avgMag[k] = Math.sqrt(sumPower[k] / Math.max(1, frames));
  const cReal = new Float32Array(fftSize);
  const cImag = new Float32Array(fftSize);
  const ceps = new Float32Array(half + 1);
  const envFull = new Float32Array(half + 1);
  const lifter = f0Hint > 60 ? Math.min(0.0019 * sampleRate, sampleRate / (1.35 * f0Hint)) : 0.0012 * sampleRate;
  computeCepstrumAndEnvelope(avgMag, cReal, cImag, ceps, lifter, envFull);

  const envDb = envFull.slice(0, numBins);

  return {
    db,
    envDb,
    binHz,
    maxHz: maxDispHz,
    f0: f0Hint || 0,
  };
}

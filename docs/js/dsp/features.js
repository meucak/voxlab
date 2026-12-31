/**
 * Vocal acoustic feature extraction:
 * - Harmonics H1..H8 & raw H1-H2
 * - Formant-corrected H1*-H2* via pitch-adaptive cepstral liftering
 * - H1-A3 (glottal closure sharpness proxy) & spectral tilt (dB/oct)
 * - Singer's Formant / Twang ratio (2.5-3.5 kHz vs 0.3-1.2 kHz)
 * - Presence / Fry-brightness ratio (2-5 kHz vs 0.2-1.5 kHz)
 * - CPP (Cepstral Peak Prominence, dB)
 * - SHR (Subharmonic-to-Harmonic Ratio + quarter-harmonic comb contrast)
 * - Band-wise aperiodicity (D4C-inspired: 4 frequency bands)
 * - Cycle/frame Jitter (%) & Shimmer (%)
 * - Low-frequency amplitude modulation ratio (40-160 Hz, false cord proxy)
 * - Vibrato rate (Hz) & extent (cents)
 */

import { parabolicPeak } from "./fft.js";

function samplePeakDb(magDb, freqHz, binHz, tolHz) {
  const half = magDb.length - 1;
  const lo = Math.max(1, Math.floor((freqHz - tolHz) / binHz));
  const hi = Math.min(half - 1, Math.ceil((freqHz + tolHz) / binHz));
  if (lo > hi) {
    const idx = Math.max(0, Math.min(half, Math.round(freqHz / binHz)));
    return { freq: idx * binHz, db: magDb[idx], bin: idx };
  }
  let best = lo;
  let bestVal = magDb[lo];
  for (let i = lo + 1; i <= hi; i++) {
    if (magDb[i] > bestVal) {
      bestVal = magDb[i];
      best = i;
    }
  }
  const ref = parabolicPeak(magDb, best);
  return { freq: ref.index * binHz, db: ref.value, bin: ref.index };
}

function samplePeakLin(mag, freqHz, binHz, tolHz) {
  const half = mag.length - 1;
  const lo = Math.max(1, Math.floor((freqHz - tolHz) / binHz));
  const hi = Math.min(half - 1, Math.ceil((freqHz + tolHz) / binHz));
  if (lo > hi) {
    const idx = Math.max(0, Math.min(half, Math.round(freqHz / binHz)));
    return mag[idx];
  }
  let best = mag[lo];
  for (let i = lo + 1; i <= hi; i++) {
    if (mag[i] > best) best = mag[i];
  }
  return best;
}

function bandEnergy(mag, binHz, fLo, fHi) {
  const half = mag.length - 1;
  const lo = Math.max(1, Math.floor(fLo / binHz));
  const hi = Math.min(half, Math.ceil(fHi / binHz));
  if (hi < lo) return 1e-12;
  let sum = 0;
  for (let i = lo; i <= hi; i++) {
    sum += mag[i] * mag[i];
  }
  return Math.max(sum, 1e-12);
}

/**
 * Cepstral Peak Prominence (Hillenbrand-style regression baseline in dB).
 * Uses real cepstrum computed from dB-scaled magnitude spectrum.
 * Returns prominence scaled to standard speech-science dB range (~10-20 dB clean, ~2-6 dB noisy/scream).
 */
export function computeCPP(ceps, sampleRate, minHz = 60, maxHz = 1100) {
  const half = ceps.length - 1;
  const qLo = Math.max(2, Math.floor(sampleRate / maxHz));
  const qHi = Math.min(half - 2, Math.ceil(sampleRate / minHz));
  if (qHi - qLo < 6) return 0;

  let peakQ = qLo;
  let peakVal = -Infinity;
  let sumQ = 0;
  let sumY = 0;
  let sumQQ = 0;
  let sumQY = 0;
  const count = qHi - qLo + 1;

  for (let q = qLo; q <= qHi; q++) {
    const y = ceps[q];
    if (y > peakVal) {
      peakVal = y;
      peakQ = q;
    }
    sumQ += q;
    sumY += y;
    sumQQ += q * q;
    sumQY += q * y;
  }

  const denom = count * sumQQ - sumQ * sumQ;
  const slope = denom > 1e-9 ? (count * sumQY - sumQ * sumY) / denom : 0;
  const intercept = (sumY - slope * sumQ) / count;
  const baseline = slope * peakQ + intercept;
  // Scale matches Hillenbrand's FFT-normalized dB prominence convention
  return Math.max(0, (peakVal - baseline) * 3.5);
}

/**
 * Analytical Iseli & Alwan (2004) single-formant resonance boost (in dB) at frequency f.
 * Removes vocal tract F1 amplification from H1 and H2 so H1*-H2* measures the TRUE glottal source tilt!
 */
function formantBoostDb(freqHz, formantHz, bwHz) {
  const halfBw2 = (bwHz * 0.5) * (bwHz * 0.5);
  const f1_2 = formantHz * formantHz;
  const num = (f1_2 + halfBw2) * (f1_2 + halfBw2);
  const d1 = (formantHz - freqHz) * (formantHz - freqHz) + halfBw2;
  const d2 = (formantHz + freqHz) * (formantHz + freqHz) + halfBw2;
  return 10 * Math.log10(num / Math.max(d1 * d2, 1e-9));
}

/**
 * Estimate F1 frequency (350..950 Hz) robustly from harmonics k >= 2 (or spectral peak above 1.5*f0)
 * so high-pitched fundamentals (H1 >= 280 Hz in head voice!) are never mistaken for F1!
 */
function estimateF1Hz(magDb, harmonics, binHz, f0 = 0) {
  if (harmonics && harmonics.length >= 2) {
    let bestHz = 0;
    let bestDb = -Infinity;
    const fMin = Math.max(320, f0 * 1.45);
    for (let i = 1; i < harmonics.length; i++) {
      const h = harmonics[i];
      if (h.freq >= fMin && h.freq <= 1050 && h.db > bestDb) {
        bestDb = h.db;
        bestHz = h.freq;
      }
    }
    if (bestHz > 0) {
      // If H_peak is buried > 22 dB below H1, there is no strong F1 boosting H2 — return 0 (no correction)
      const h1Db = harmonics[0].db;
      if (bestDb < h1Db - 22) return 0;
      return bestHz;
    }
  }

  const half = magDb.length - 1;
  const lo = Math.max(2, Math.floor(Math.max(320, f0 * 1.45) / binHz));
  const hi = Math.min(half - 2, Math.ceil(950 / binHz));
  let bestHz = 0;
  let bestDb = -Infinity;
  for (let i = lo; i <= hi; i++) {
    if (magDb[i] > bestDb) {
      bestDb = magDb[i];
      bestHz = i * binHz;
    }
  }
  return bestHz;
}

/**
 * Extract spectral/harmonic/subharmonic/aperiodicity features for a single frame.
 */
export function extractFrameFeatures(
  mag,
  magDb,
  envDb,
  ceps,
  f0,
  sampleRate,
  fftSize
) {
  const binHz = sampleRate / fftSize;
  const nyquist = sampleRate * 0.5;
  const half = mag.length - 1;

  // Broadband metrics (valid even when unvoiced!)
  const eLow = bandEnergy(mag, binHz, 80, 400);
  const eMid = bandEnergy(mag, binHz, 300, 1200);
  const eSing = bandEnergy(mag, binHz, 2500, 3500);
  const eBasePres = bandEnergy(mag, binHz, 200, 1500);
  const ePres = bandEnergy(mag, binHz, 2000, 5000);
  const eAir = bandEnergy(mag, binHz, 4000, Math.min(10000, nyquist - 100));

  const twangDb = 10 * Math.log10(eSing / eMid);
  const presenceDb = 10 * Math.log10(ePres / eBasePres);
  const airRatioDb = 10 * Math.log10(eAir / (eLow + eMid));

  // Spectral centroid & flatness (80..8000 Hz)
  const cLo = Math.max(1, Math.floor(80 / binHz));
  const cHi = Math.min(half, Math.ceil(Math.min(8000, nyquist - 100) / binHz));
  let numC = 0;
  let denC = 1e-12;
  let logSum = 0;
  let linSum = 0;
  let flatCount = 0;
  for (let i = cLo; i <= cHi; i++) {
    const p = mag[i] * mag[i];
    const m = Math.max(mag[i], 1e-10);
    numC += i * binHz * p;
    denC += p;
    logSum += Math.log(m);
    linSum += m;
    flatCount++;
  }
  const centroidHz = numC / denC;
  const flatness =
    flatCount > 0 && linSum > 1e-12
      ? Math.min(1, Math.exp(logSum / flatCount) / (linSum / flatCount))
      : 1;

  const cppDb = computeCPP(ceps, sampleRate);

  if (!f0 || f0 < 55 || f0 > 1200) {
    return {
      twangDb,
      presenceDb,
      airRatioDb,
      centroidHz,
      flatness,
      cppDb,
      h1Db: null,
      h2Db: null,
      h1h2Raw: null,
      h1h2Corr: null,
      h1a3: null,
      spectralTilt: null,
      shr: 0,
      subContrastDb: 0,
      aperiodicity: [1, 1, 1, 1],
      harmonics: null,
    };
  }

  // Harmonics H1..H8
  const tol = Math.max(18, 0.1 * f0);
  const hCount = Math.min(10, Math.floor((nyquist - 200) / f0));
  const harmonics = [];
  for (let k = 1; k <= hCount; k++) {
    const target = k * f0;
    const pk = samplePeakDb(magDb, target, binHz, Math.min(tol, 0.28 * f0));
    const eBin = Math.max(0, Math.min(half, Math.round(pk.freq / binHz)));
    harmonics.push({
      k,
      freq: pk.freq,
      db: pk.db,
      envDb: envDb ? envDb[eBin] : 0,
    });
  }

  const h1 = harmonics[0];
  const h2 = harmonics[1] ?? null;
  const h1Db = h1 ? h1.db : null;
  const h2Db = h2 ? h2.db : null;
  const h1h2Raw = h1 && h2 ? h1.db - h2.db : null;

  // Analytical Iseli-Alwan F1 formant correction (clamped to avoid over-correction on sparse high-pitch tones)
  let h1h2Corr = h1h2Raw;
  if (h1 && h2) {
    const estF1 = estimateF1Hz(magDb, harmonics, binHz, f0);
    if (estF1 > 0) {
      const estB1 = 90 + 0.05 * estF1; // realistic vowel F1 bandwidth (~110-140 Hz)
      const boostH1 = Math.max(-2, Math.min(18, formantBoostDb(h1.freq, estF1, estB1)));
      const boostH2 = Math.max(-2, Math.min(18, formantBoostDb(h2.freq, estF1, estB1)));
      // Only remove F1 boost relative to H1 (damped cleanly for robustness)
      const corrDelta = Math.max(-8, Math.min(14, boostH2 - boostH1));
      h1h2Corr = h1h2Raw + corrDelta * 0.72;
    }
  }

  // A3: strongest harmonic inside [2000, 3400] Hz
  let a3Db = null;
  for (let k = 2; k <= Math.floor(Math.min(3600, nyquist - 200) / f0); k++) {
    const freq = k * f0;
    if (freq >= 2000 && freq <= 3400) {
      const pk = samplePeakDb(magDb, freq, binHz, Math.min(tol, 0.22 * f0));
      if (a3Db === null || pk.db > a3Db) a3Db = pk.db;
    }
  }
  const h1a3 = h1 && a3Db !== null ? h1.db - a3Db : null;

  // Spectral tilt (dB per octave) across harmonics up to 4500 Hz
  let sx = 0,
    sy = 0,
    sxx = 0,
    sxy = 0,
    sc = 0;
  for (const h of harmonics) {
    if (h.freq > 4500) break;
    const x = Math.log2(h.k);
    const y = h.db;
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
    sc++;
  }
  const denomT = sc * sxx - sx * sx;
  const spectralTilt = sc >= 3 && denomT > 1e-6 ? (sc * sxy - sx * sy) / denomT : null;

  // Subharmonic-to-Harmonic Ratio (Sun 2002 inspired) + Quarter-harmonic comb contrast
  // Period doubling puts peaks at (k - 0.5) * f0 while (k - 0.25) / (k - 0.75) stay low!
  const subMaxK = Math.min(8, Math.floor((Math.min(3500, nyquist - 200)) / f0));
  let sumHarmLin = 0;
  let sumSubLin = 0;
  let subExcessSum = 0;
  let subExcessCount = 0;
  const subTol = Math.max(10, 0.08 * f0);

  for (let k = 1; k <= subMaxK; k++) {
    const hVal = samplePeakLin(mag, k * f0, binHz, subTol);
    const sFreq = (k - 0.5) * f0;
    if (sFreq < 35) continue;
    const sVal = samplePeakLin(mag, sFreq, binHz, subTol);

    // Quarter-harmonic troughs flank the subharmonic peak
    const q1 = samplePeakLin(mag, (k - 0.75) * f0, binHz, subTol * 0.8);
    const q2 = samplePeakLin(mag, (k - 0.25) * f0, binHz, subTol * 0.8);
    const trough = 0.5 * (q1 + q2);

    sumHarmLin += hVal;
    sumSubLin += sVal;

    // Only count genuine comb-like peak above neighboring quarter-harmonics
    if (hVal > 1e-5) {
      const sDb = 20 * Math.log10(Math.max(sVal, 1e-9));
      const tDb = 20 * Math.log10(Math.max(trough, 1e-9));
      subExcessSum += sDb - tDb;
      subExcessCount++;
    }
  }

  let shr = sumHarmLin > 1e-7 ? Math.min(1.5, sumSubLin / sumHarmLin) : 0;
  let subContrastDb = subExcessCount > 0 ? subExcessSum / subExcessCount : 0;

  // Dual-check for octave-locked period doubling:
  // If YIN locked onto the subharmonic f0/2 (e.g. 55-95 Hz), the "odd" harmonics are actually
  // the subharmonics and the "even" harmonics are the TRUE fundamental's harmonics!
  // Compute odd/even ratio when f0 <= 115 Hz and take the stronger subharmonic evidence.
  if (f0 <= 115 && harmonics.length >= 6) {
    let sumEven = 0;
    let sumOdd = 0;
    let oddMinusTrough = 0;
    let oddCount = 0;
    const altF0 = 2 * f0;
    for (let k = 1; k <= 5; k++) {
      const eVal = samplePeakLin(mag, k * altF0, binHz, subTol);
      const oVal = samplePeakLin(mag, (k - 0.5) * altF0, binHz, subTol);
      const q1 = samplePeakLin(mag, (k - 0.75) * altF0, binHz, subTol * 0.8);
      const q2 = samplePeakLin(mag, (k - 0.25) * altF0, binHz, subTol * 0.8);
      const tr = 0.5 * (q1 + q2);
      sumEven += eVal;
      sumOdd += oVal;
      if (eVal > 1e-5) {
        oddMinusTrough +=
          20 * Math.log10(Math.max(oVal, 1e-9)) - 20 * Math.log10(Math.max(tr, 1e-9));
        oddCount++;
      }
    }
    if (sumEven > 1e-6) {
      const altRatio = Math.min(1.5, sumOdd / sumEven);
      const altContrast = oddCount > 0 ? oddMinusTrough / oddCount : 0;
      if (altRatio > 0.25 && altRatio < 1.25 && altContrast > 4 && altContrast > subContrastDb) {
        shr = Math.max(shr, altRatio);
        subContrastDb = Math.max(subContrastDb, altContrast);
      }
    }
  }

  // Band-wise aperiodicity (D4C-inspired harmonic vs inter-harmonic energy ratio)
  const bands = [
    [80, 400],
    [400, 1500],
    [1500, 4000],
    [4000, Math.min(10000, nyquist - 100)],
  ];
  const aperiodicity = [0, 0, 0, 0];

  for (let b = 0; b < 4; b++) {
    const [bLo, bHi] = bands[b];
    const loBin = Math.max(1, Math.floor(bLo / binHz));
    const hiBin = Math.min(half, Math.ceil(bHi / binHz));
    if (hiBin <= loBin) {
      aperiodicity[b] = flatness;
      continue;
    }

    // For very narrow spacing (low f0 relative to binHz) or high band, check resolution
    if (f0 < binHz * 2.5) {
      aperiodicity[b] = flatness;
      continue;
    }

    let harmE = 0;
    let interE = 0;
    for (let i = loBin; i <= hiBin; i++) {
      const freq = i * binHz;
      const ratio = freq / f0;
      const dist = Math.abs(ratio - Math.round(ratio));
      const p = mag[i] * mag[i];
      if (dist <= 0.19) {
        harmE += p;
      } else {
        interE += p;
      }
    }
    const tot = harmE + interE;
    if (tot < 1e-12) {
      aperiodicity[b] = 1;
    } else {
      // Scale gently so a clean periodic tone stays near 0.0-0.1 and noise approaches 0.9-1.0
      // (pure white noise has 38% in harm region vs 62% inter region -> normalize by 0.62)
      const raw = interE / tot;
      aperiodicity[b] = Math.max(0, Math.min(1, raw / 0.62));
    }
  }

  return {
    twangDb,
    presenceDb,
    airRatioDb,
    centroidHz,
    flatness,
    cppDb,
    h1Db,
    h2Db,
    h1h2Raw,
    h1h2Corr,
    h1a3,
    spectralTilt,
    shr,
    subContrastDb,
    aperiodicity,
    harmonics,
  };
}

/**
 * Compute low-frequency amplitude modulation energy ratio (40-160 Hz)
 * on the audio segment envelope — strong indicator of false cord / ventricular fold vibration.
 */
export function computeLowFreqModulationRatio(samples, startIdx, endIdx, sampleRate) {
  const len = Math.max(0, endIdx - startIdx);
  if (len < Math.floor(sampleRate * 0.08)) return 0;

  // Downsample envelope by averaging rectified signal into ~1000 Hz envelope rate
  const step = Math.max(1, Math.floor(sampleRate / 1000));
  const envRate = sampleRate / step;
  const envLen = Math.floor(len / step);
  if (envLen < 64) return 0;

  const env = new Float32Array(envLen);
  let mean = 0;
  for (let i = 0; i < envLen; i++) {
    let s = 0;
    const base = startIdx + i * step;
    for (let j = 0; j < step; j++) {
      s += Math.abs(samples[base + j]);
    }
    const v = s / step;
    env[i] = v;
    mean += v;
  }
  mean /= envLen;
  if (mean < 1e-6) return 0;

  // Remove DC and apply Hann window, direct DFT only on needed bins (10..300 Hz)
  let totalPow = 0;
  let modPow = 0;
  const maxBins = Math.min(512, envLen);
  const fMin = 10;
  const fMax = Math.min(300, envRate * 0.48);

  const centered = new Float32Array(maxBins);
  for (let i = 0; i < maxBins; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (maxBins - 1));
    centered[i] = (env[i] - mean) * w;
  }

  const df = envRate / maxBins;
  const kStart = Math.max(1, Math.ceil(fMin / df));
  const kEnd = Math.floor(fMax / df);

  for (let k = kStart; k <= kEnd; k++) {
    let re = 0;
    let im = 0;
    const omega = (-2 * Math.PI * k) / maxBins;
    for (let i = 0; i < maxBins; i++) {
      const ang = omega * i;
      re += centered[i] * Math.cos(ang);
      im += centered[i] * Math.sin(ang);
    }
    const p = re * re + im * im;
    totalPow += p;
    const freq = k * df;
    if (freq >= 40 && freq <= 160) {
      modPow += p;
    }
  }

  // Also normalize by envelope variance relative to DC
  let acVar = 0;
  for (let i = 0; i < maxBins; i++) acVar += centered[i] * centered[i];
  const depth = Math.sqrt(acVar / maxBins) / mean;

  if (totalPow < 1e-12 || depth < 0.04) return 0;
  return Math.min(1, (modPow / totalPow) * Math.min(1, depth * 2.5));
}

/**
 * Compute vibrato rate (Hz) and extent (cents) on steady voiced pitch contour.
 */
export function computeVibrato(f0Values, frameRateHz) {
  const valid = [];
  for (let i = 0; i < f0Values.length; i++) {
    if (f0Values[i] > 0) valid.push(1200 * Math.log2(f0Values[i] / 440));
  }
  if (valid.length < Math.max(18, Math.floor(frameRateHz * 0.45))) {
    return { present: false, rateHz: 0, extentCents: 0 };
  }

  // Detrend with simple linear fit so steady slides don't look like vibrato
  const n = valid.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += valid[i];
    sxx += i * i;
    sxy += i * valid[i];
  }
  const denom = n * sxx - sx * sx;
  const slope = denom > 1e-9 ? (n * sxy - sx * sy) / denom : 0;
  const intercept = (sy - slope * sx) / n;

  const detrend = new Float32Array(n);
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const v = valid[i] - (slope * i + intercept);
    detrend[i] = v;
    varSum += v * v;
  }
  const stdCents = Math.sqrt(varSum / n);
  if (stdCents < 12) {
    return { present: false, rateHz: 0, extentCents: 0 };
  }

  // Search autocorrelation peak between 3.5 Hz and 9.0 Hz
  const minLag = Math.max(2, Math.floor(frameRateHz / 9.0));
  const maxLag = Math.min(n >> 1, Math.ceil(frameRateHz / 3.5));
  let bestLag = 0;
  let bestR = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i < n - lag; i++) {
      s += detrend[i] * detrend[i + lag];
      e1 += detrend[i] * detrend[i];
      e2 += detrend[i + lag] * detrend[i + lag];
    }
    const r = s / Math.sqrt(Math.max(e1 * e2, 1e-9));
    if (r > bestR) {
      bestR = r;
      bestLag = lag;
    }
  }

  if (bestR > 0.45 && bestLag > 0) {
    const rateHz = frameRateHz / bestLag;
    const extentCents = stdCents * Math.SQRT2;
    return { present: true, rateHz, extentCents: Math.min(extentCents, 250) };
  }
  return { present: false, rateHz: 0, extentCents: 0 };
}

/**
 * Compute perturbation metrics (local Jitter % and Shimmer %) on adjacent steady voiced frames.
 */
export function computeJitterShimmer(frames, indices) {
  let jSum = 0;
  let jDen = 0;
  let jCount = 0;
  let sSum = 0;
  let sDen = 0;
  let sCount = 0;

  for (let idx = 1; idx < indices.length; idx++) {
    const prevIdx = indices[idx - 1];
    const currIdx = indices[idx];
    if (currIdx !== prevIdx + 1) continue;

    const a = frames[prevIdx];
    const b = frames[currIdx];
    if (a.f0 > 0 && b.f0 > 0 && a.confidence >= 0.5 && b.confidence >= 0.5) {
      const relF = Math.abs(b.f0 - a.f0) / (0.5 * (a.f0 + b.f0));
      if (relF < 0.08) {
        const pA = 1 / a.f0;
        const pB = 1 / b.f0;
        jSum += Math.abs(pB - pA);
        jDen += 0.5 * (pA + pB);
        jCount++;
      }
      if (a.rms > 1e-4 && b.rms > 1e-4) {
        const relA = Math.abs(b.rms - a.rms) / (0.5 * (a.rms + b.rms));
        if (relA < 0.5) {
          sSum += Math.abs(b.rms - a.rms);
          sDen += 0.5 * (a.rms + b.rms);
          sCount++;
        }
      }
    }
  }

  return {
    jitterPct: jCount >= 3 && jDen > 1e-12 ? (jSum / jDen) * 100 : null,
    shimmerPct: sCount >= 3 && sDen > 1e-12 ? (sSum / sDen) * 100 : null,
    pairs: jCount,
  };
}

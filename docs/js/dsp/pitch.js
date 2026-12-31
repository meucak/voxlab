/**
 * Fast FFT-accelerated YIN pitch detector (de Cheveigné & Kawahara 2002)
 * with parabolic interpolation, Boersma-style HNR autocorrelation estimate,
 * octave-jump smoothing, and musical note / cents conversion.
 */

import { fft, nextPowerOfTwo } from "./fft.js";

const NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];

export function hzToMidi(hz) {
  if (!hz || hz <= 0) return null;
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function hzToNoteInfo(hz) {
  if (!hz || hz <= 0 || !Number.isFinite(hz)) {
    return { name: "—", octave: null, midi: null, cents: 0, targetHz: 0 };
  }
  const midi = hzToMidi(hz);
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12];
  const octave = Math.floor(rounded / 12) - 1;
  const cents = (midi - rounded) * 100;
  return {
    name: `${name}${octave}`,
    pitchClass: name,
    octave,
    midi,
    cents,
    targetHz: midiToHz(rounded),
  };
}

export function createYinScratch(windowSize) {
  const fftSize = nextPowerOfTwo(windowSize * 2);
  return {
    windowSize,
    fftSize,
    xReal: new Float32Array(fftSize),
    xImag: new Float32Array(fftSize),
    yReal: new Float32Array(fftSize),
    yImag: new Float32Array(fftSize),
    prefixSq: new Float64Array(windowSize * 2 + 1),
    diff: new Float32Array(windowSize),
    cmndf: new Float32Array(windowSize),
  };
}

/**
 * Detect fundamental frequency f0 using FFT-accelerated YIN.
 * Input frame should ideally contain at least `windowSize + maxLag` samples
 * (for exact sliding energy); if shorter, zero-padded tails are handled safely.
 *
 * Returns { f0, confidence, aperiodicity, tau, hnrDb }.
 */
export function detectPitchYIN(
  signal,
  offset,
  sampleRate,
  scratch,
  options = {}
) {
  const minHz = options.minHz ?? 60;
  const maxHz = options.maxHz ?? 1150;
  const threshold = options.threshold ?? 0.16;

  const W = scratch.windowSize;
  const N = scratch.fftSize;
  const minLag = Math.max(2, Math.floor(sampleRate / maxHz));
  const maxLag = Math.min(W - 2, Math.ceil(sampleRate / minHz));

  const avail = Math.max(0, Math.min(signal.length - offset, W * 2));
  if (avail < W / 2) {
    return { f0: 0, confidence: 0, aperiodicity: 1, tau: 0, hnrDb: -10 };
  }

  const { xReal, xImag, yReal, yImag, prefixSq, diff, cmndf } = scratch;
  prefixSq[0] = 0;

  let energy0 = 0;
  for (let i = 0; i < N; i++) {
    const val = i < avail ? signal[offset + i] : 0;
    if (i < W) {
      xReal[i] = val;
      energy0 += val * val;
    } else {
      xReal[i] = 0;
    }
    xImag[i] = 0;

    yReal[i] = val;
    yImag[i] = 0;

    if (i < W * 2) {
      prefixSq[i + 1] = prefixSq[i] + val * val;
    }
  }

  if (energy0 < 1e-8) {
    return { f0: 0, confidence: 0, aperiodicity: 1, tau: 0, hnrDb: -10 };
  }

  // Cross-correlation r(tau) = sum_{j=0}^{W-1} x[j] * x[j + tau]
  fft(xReal, xImag, false);
  fft(yReal, yImag, false);
  for (let k = 0; k < N; k++) {
    // conj(X) * Y
    const ar = xReal[k];
    const ai = xImag[k];
    const br = yReal[k];
    const bi = yImag[k];
    xReal[k] = ar * br + ai * bi;
    xImag[k] = ar * bi - ai * br;
  }
  fft(xReal, xImag, true);

  // Difference function d(tau)
  diff[0] = 0;
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    const eTau = prefixSq[tau + W] - prefixSq[tau];
    const d = Math.max(0, energy0 + eTau - 2 * xReal[tau]);
    diff[tau] = d;
    runningSum += d;
    cmndf[tau] = runningSum > 1e-12 ? (d * tau) / runningSum : 1;
  }

  // Step 4: Absolute threshold search (prefers lowest lag / fundamental, avoids sub-octave traps)
  let bestTau = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmndf[tau] < threshold) {
      while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  // Fallback: global minimum inside [minLag, maxLag]
  if (bestTau === -1) {
    let minVal = Infinity;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        bestTau = tau;
      }
    }
  }

  if (bestTau <= 0) {
    return { f0: 0, confidence: 0, aperiodicity: 1, tau: 0, hnrDb: -10 };
  }

  // Step 5: Parabolic interpolation on CMNDF
  let tauRef = bestTau;
  if (bestTau > minLag && bestTau < maxLag) {
    const s0 = cmndf[bestTau - 1];
    const s1 = cmndf[bestTau];
    const s2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      const delta = (s2 - s0) / denom;
      if (Math.abs(delta) < 1) {
        tauRef = bestTau + delta;
      }
    }
  }

  const aperiodicity = Math.max(0, Math.min(1, cmndf[bestTau]));
  const confidence = Math.max(0, Math.min(1, 1 - aperiodicity));
  const f0 = sampleRate / tauRef;

  // Estimate HNR via normalized autocorrelation at lag tauRef (with overlap compensation)
  const tauInt = Math.round(tauRef);
  const eLag = prefixSq[tauInt + W] - prefixSq[tauInt];
  const denomE = Math.sqrt(Math.max(energy0 * eLag, 1e-12));
  // Linearly interpolate cross-correlation at tauRef
  const tLo = Math.floor(tauRef);
  const tHi = Math.min(maxLag, tLo + 1);
  const frac = tauRef - tLo;
  const rVal = xReal[tLo] * (1 - frac) + xReal[tHi] * frac;
  const rNorm = Math.max(0.01, Math.min(0.999, rVal / denomE));
  const hnrDb = Math.max(-10, Math.min(35, 10 * Math.log10(rNorm / (1 - rNorm))));

  if (f0 < minHz * 0.92 || f0 > maxHz * 1.08 || !Number.isFinite(f0)) {
    return { f0: 0, confidence: 0, aperiodicity: 1, tau: 0, hnrDb: -10 };
  }

  return { f0, confidence, aperiodicity, tau: tauRef, hnrDb };
}

/**
 * Median-based octave-jump smoother for frame f0 arrays.
 * Preserves real glissandi & vibrato while killing isolated single-frame octave errors.
 */
export function smoothPitchContour(frames, minConfidence = 0.42) {
  const n = frames.length;
  const out = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const f = frames[i];
    if (f.confidence < minConfidence || f.f0 <= 0) {
      out[i] = 0;
      continue;
    }

    // Collect local confident neighbors
    const neigh = [];
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      if (frames[j].confidence >= minConfidence && frames[j].f0 > 0) {
        neigh.push(frames[j].f0);
      }
    }
    if (neigh.length < 3) {
      out[i] = f.f0;
      continue;
    }
    neigh.sort((a, b) => a - b);
    const med = neigh[neigh.length >> 1];
    const ratio = f.f0 / med;

    // Fix pure single-frame octave slip (2x or 0.5x)
    if (ratio > 1.85 && ratio < 2.15) {
      out[i] = f.f0 * 0.5;
    } else if (ratio > 0.46 && ratio < 0.54) {
      out[i] = f.f0 * 2.0;
    } else {
      out[i] = f.f0;
    }
  }

  return out;
}

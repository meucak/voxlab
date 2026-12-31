/**
 * Radix-2 Cooley-Tukey FFT, windowing, and real cepstrum utilities.
 * Zero allocations in hot loops: plans are cached per FFT size.
 */

const fftPlanCache = new Map();
const windowCache = new Map();

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

export function getFFTPlan(size) {
  if (!isPowerOfTwo(size)) {
    throw new Error(`FFT size must be a power of 2, got ${size}`);
  }
  let plan = fftPlanCache.get(size);
  if (plan) return plan;

  const bits = Math.round(Math.log2(size));
  const bitRev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  const cosTable = new Float32Array(size >> 1);
  const sinTable = new Float32Array(size >> 1);
  for (let i = 0; i < (size >> 1); i++) {
    const angle = (-2 * Math.PI * i) / size;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }

  plan = { size, bitRev, cosTable, sinTable };
  fftPlanCache.set(size, plan);
  return plan;
}

/**
 * In-place complex FFT.
 * If inverse === true, computes IFFT with 1/N normalization.
 */
export function fft(real, imag, inverse = false) {
  const n = real.length;
  const plan = getFFTPlan(n);
  const { bitRev, cosTable, sinTable } = plan;

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (j > i) {
      let tmp = real[i];
      real[i] = real[j];
      real[j] = tmp;
      tmp = imag[i];
      imag[i] = imag[j];
      imag[j] = tmp;
    }
  }

  const sign = inverse ? -1 : 1;
  for (let half = 1; half < n; half <<= 1) {
    const step = half << 1;
    const tableStep = n / step;
    for (let i = 0; i < n; i += step) {
      let tIdx = 0;
      for (let j = 0; j < half; j++) {
        const k = i + j;
        const m = k + half;
        const wr = cosTable[tIdx];
        const wi = sign * sinTable[tIdx];
        const tr = wr * real[m] - wi * imag[m];
        const ti = wr * imag[m] + wi * real[m];
        real[m] = real[k] - tr;
        imag[m] = imag[k] - ti;
        real[k] += tr;
        imag[k] += ti;
        tIdx += tableStep;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      real[i] *= invN;
      imag[i] *= invN;
    }
  }
}

export function getWindow(type, size) {
  const key = `${type}:${size}`;
  let cached = windowCache.get(key);
  if (cached) return cached;

  const w = new Float32Array(size);
  let sum = 0;
  let sumSq = 0;

  for (let i = 0; i < size; i++) {
    const x = i / (size - 1);
    let val = 1;
    if (type === "hann") {
      val = 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
    } else if (type === "blackman-harris") {
      val =
        0.35875 -
        0.48829 * Math.cos(2 * Math.PI * x) +
        0.14128 * Math.cos(4 * Math.PI * x) -
        0.01168 * Math.cos(6 * Math.PI * x);
    }
    w[i] = val;
    sum += val;
    sumSq += val * val;
  }

  cached = { w, sum, sumSq, coherentGain: sum / size };
  windowCache.set(key, cached);
  return cached;
}

/**
 * Compute normalized one-sided magnitude spectrum (amplitude units).
 * Peak of a sine wave of amplitude A at bin center equals A.
 */
export function computeMagnitudeSpectrum(
  frame,
  windowObj,
  realBuf,
  imagBuf,
  magOut
) {
  const n = realBuf.length;
  const fLen = Math.min(frame.length, n);
  const w = windowObj.w;

  for (let i = 0; i < fLen; i++) {
    realBuf[i] = frame[i] * w[i];
    imagBuf[i] = 0;
  }
  for (let i = fLen; i < n; i++) {
    realBuf[i] = 0;
    imagBuf[i] = 0;
  }

  fft(realBuf, imagBuf, false);

  const half = n >> 1;
  const norm = 1 / windowObj.sum;
  magOut[0] = Math.hypot(realBuf[0], imagBuf[0]) * norm;
  for (let k = 1; k < half; k++) {
    magOut[k] = 2 * Math.hypot(realBuf[k], imagBuf[k]) * norm;
  }
  magOut[half] = Math.hypot(realBuf[half], imagBuf[half]) * norm;
}

export function magToDb(mag, floorDb = -120) {
  const v = 20 * Math.log10(Math.max(mag, 1e-10));
  return v < floorDb ? floorDb : v;
}

/**
 * Compute real cepstrum (in dB-scaled domain) from one-sided magnitude spectrum.
 * Returns cepstrum[0..N/2] and also optionally computes liftered smooth spectral envelope (dB).
 */
export function computeCepstrumAndEnvelope(
  mag,
  cReal,
  cImag,
  cepsOut,
  lifterCutoffSamples = 0,
  envDbOut = null
) {
  const n = cReal.length;
  const half = n >> 1;

  for (let k = 0; k <= half; k++) {
    const db = 20 * Math.log10(Math.max(mag[k], 1e-7));
    cReal[k] = db;
    cImag[k] = 0;
  }
  for (let k = 1; k < half; k++) {
    cReal[n - k] = cReal[k];
    cImag[n - k] = 0;
  }

  // Real even sequence: forward/inverse FFT yields real cepstrum
  fft(cReal, cImag, true);

  for (let q = 0; q <= half; q++) {
    cepsOut[q] = cReal[q];
  }

  if (envDbOut && lifterCutoffSamples > 0) {
    const cut = Math.min(Math.max(Math.round(lifterCutoffSamples), 2), half - 1);
    const taper = Math.max(2, Math.floor(cut * 0.25));
    for (let q = 0; q <= half; q++) {
      let g = 0;
      if (q <= cut - taper) {
        g = 1;
      } else if (q <= cut) {
        const t = (q - (cut - taper)) / taper;
        g = 0.5 * (1 + Math.cos(Math.PI * t));
      }
      cReal[q] *= g;
      cImag[q] = 0;
      if (q > 0 && q < half) {
        cReal[n - q] = cReal[q];
        cImag[n - q] = 0;
      }
    }
    fft(cReal, cImag, false);
    for (let k = 0; k <= half; k++) {
      envDbOut[k] = cReal[k];
    }
  }
}

/**
 * Parabolic interpolation around peak index i of an array.
 * Returns { index, value }.
 */
export function parabolicPeak(arr, i) {
  const last = arr.length - 1;
  if (i <= 0 || i >= last) {
    return { index: i, value: arr[i] };
  }
  const y0 = arr[i - 1];
  const y1 = arr[i];
  const y2 = arr[i + 1];
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) < 1e-12) {
    return { index: i, value: y1 };
  }
  const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
  const value = y1 - 0.25 * (y0 - y2) * delta;
  return { index: i + delta, value };
}

export function nextPowerOfTwo(x) {
  let p = 1;
  while (p < x) p <<= 1;
  return p;
}

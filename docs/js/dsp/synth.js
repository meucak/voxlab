/**
 * Deterministic synthetic vocal test signal generator.
 * Lets users (and unit tests) verify pitch, H1*-H2*, SHR, HNR, CPP, vibrato,
 * false cord modulation, and clipping detection without needing a microphone.
 */

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

/**
 * Simple two-pole resonator (biquad bandpass) to emulate vocal tract formants (F1, F2, F3).
 */
function applyFormant(input, sampleRate, freq, bw) {
  const r = Math.exp((-Math.PI * bw) / sampleRate);
  const theta = (2 * Math.PI * freq) / sampleRate;
  const a1 = -2 * r * Math.cos(theta);
  const a2 = r * r;
  const gain = 1 - r;
  const out = new Float32Array(input.length);
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const y = gain * input[i] - a1 * y1 - a2 * y2;
    out[i] = y;
    y2 = y1;
    y1 = y;
  }
  return out;
}

function applyVowelFilter(src, sr, f1 = 720, f2 = 1220, f3 = 2650) {
  const p1 = applyFormant(src, sr, f1, 80);
  const p2 = applyFormant(src, sr, f2, 100);
  const p3 = applyFormant(src, sr, f3, 130);
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = 0.55 * p1[i] + 0.3 * p2[i] + 0.15 * p3[i];
  }
  return out;
}

function normalize(samples, targetPeak = 0.72) {
  let mx = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > mx) mx = a;
  }
  if (mx > 1e-6) {
    const g = targetPeak / mx;
    for (let i = 0; i < samples.length; i++) samples[i] *= g;
  }
  return samples;
}

function fadeEdges(samples, sr, fadeSec = 0.04) {
  const f = Math.min(samples.length >> 1, Math.floor(sr * fadeSec));
  for (let i = 0; i < f; i++) {
    const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / f);
    samples[i] *= g;
    samples[samples.length - 1 - i] *= g;
  }
  return samples;
}

/**
 * Generates an additive harmonic voice source with controlled spectral slope and optional
 * subharmonics, vibrato, breath noise, and false-cord AM rumble.
 */
export function generateSyntheticVoice(kind, durationSec = 2.6, sampleRate = 24000) {
  const n = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(n);
  const rnd = seededRand(42);

  if (kind === "chest") {
    // M1 chest voice: A3 (220 Hz), rich upper harmonics (slow tilt), clean
    const f0 = 220;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      let v = 0;
      for (let k = 1; k <= 16; k++) {
        v += Math.pow(k, -0.78) * Math.sin(2 * Math.PI * k * f0 * t);
      }
      out[i] = v + 0.008 * rnd();
    }
    return fadeEdges(normalize(applyVowelFilter(out, sampleRate, 700, 1250, 2750), 0.72), sampleRate);
  }

  if (kind === "head") {
    // M2 head / falsetto: E4 (330 Hz), dominant H1, steep harmonic roll-off, slight breath
    const f0 = 330;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      let v = 0;
      for (let k = 1; k <= 8; k++) {
        v += Math.pow(k, -2.55) * Math.sin(2 * Math.PI * k * f0 * t);
      }
      out[i] = v + 0.06 * rnd();
    }
    return fadeEdges(normalize(applyVowelFilter(out, sampleRate, 620, 1180, 2500), 0.65), sampleRate);
  }

  if (kind === "subharmonic") {
    // Period-doubled vocal fry / kargyraa: 165 Hz + clear 82.5 Hz subharmonics (0.5, 1.5, 2.5...)
    const f0 = 165;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      let v = 0;
      for (let k = 1; k <= 18; k++) {
        const amp = k % 2 === 0 ? Math.pow(k / 2, -0.85) : 0.48 * Math.pow(k / 2, -0.95);
        v += amp * Math.sin(2 * Math.PI * (k * 0.5 * f0) * t);
      }
      out[i] = v + 0.012 * rnd();
    }
    return fadeEdges(normalize(applyVowelFilter(out, sampleRate, 680, 1150, 2550), 0.72), sampleRate);
  }

  if (kind === "falsecord") {
    // Low ventricular fold rumble: 130 Hz + 78 Hz AM modulation + low-mid grit noise
    const f0 = 130;
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const mod = 0.45 + 0.55 * Math.sin(2 * Math.PI * 78 * t);
      let v = 0;
      for (let k = 1; k <= 12; k++) {
        v += Math.pow(k, -0.8) * Math.sin(2 * Math.PI * k * f0 * t);
      }
      const rough = rnd() * (0.45 + 0.55 * Math.sin(2 * Math.PI * 65 * t));
      raw[i] = v * mod + 0.55 * rough;
    }
    return fadeEdges(normalize(applyVowelFilter(raw, sampleRate, 460, 920, 1750), 0.78), sampleRate);
  }

  if (kind === "vibrato") {
    // Singing phrase with 5.4 Hz vibrato (±45 cents)
    const f0Base = 293.66; // D4
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const cents = 45 * Math.sin(2 * Math.PI * 5.4 * t);
      const f = f0Base * Math.pow(2, cents / 1200);
      phase += (2 * Math.PI * f) / sampleRate;
      let v = 0;
      for (let k = 1; k <= 12; k++) {
        v += Math.pow(k, -1.1) * Math.sin(k * phase);
      }
      out[i] = v + 0.012 * rnd();
    }
    return fadeEdges(normalize(applyVowelFilter(out, sampleRate, 690, 1280, 2850), 0.72), sampleRate);
  }

  // "demo" combined phrase: Chest -> Kafa -> Subharmonik -> Vibrato (so dragging selection is immediately awesome!)
  const sr = sampleRate;
  const s1 = generateSyntheticVoice("chest", 1.8, sr);
  const s2 = generateSyntheticVoice("head", 1.8, sr);
  const s3 = generateSyntheticVoice("subharmonic", 1.8, sr);
  const s4 = generateSyntheticVoice("falsecord", 1.8, sr);
  const gap = Math.floor(sr * 0.25);
  const total = s1.length + s2.length + s3.length + s4.length + gap * 3;
  const mix = new Float32Array(total);
  let pos = 0;
  for (const part of [s1, s2, s3, s4]) {
    mix.set(part, pos);
    pos += part.length + gap;
  }
  return mix;
}

export const SYNTH_PRESETS = [
  { id: "demo", label: "Demo (4 Teknik Bir Arada: Göğüs → Kafa → Fry → False Cord)" },
  { id: "chest", label: "Göğüs Sesi (M1 · A3 220 Hz)" },
  { id: "head", label: "Kafa / Falsetto (M2 · E4 330 Hz)" },
  { id: "subharmonic", label: "Subharmonik / Fry (110 + 55 Hz)" },
  { id: "falsecord", label: "False Cord Benzeri (78 Hz modülasyon)" },
  { id: "vibrato", label: "Vibrato (D4 · 5.4 Hz)" },
];

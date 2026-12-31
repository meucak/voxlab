/**
 * Dedicated Web Worker for non-blocking acoustic DSP analysis.
 * Keeps main thread at 60 FPS with zero stalls.
 */

import { analyzeTrack, aggregateRegion, computeSpectrumSlice } from "./dsp/analyzer.js";
import { classifyRegion, compareRegions } from "./dsp/classifier.js";

let currentSamples = null;
let currentSampleRate = 0;
let currentAnalysis = null;

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  try {
    if (msg.type === "ANALYZE_TRACK") {
      const samples = new Float32Array(msg.samples);
      currentSamples = samples;
      currentSampleRate = msg.sampleRate;

      const analysis = analyzeTrack(samples, currentSampleRate, (progress) => {
        self.postMessage({ type: "PROGRESS", progress });
      });
      currentAnalysis = analysis;

      // Send compact visualization arrays + lightweight frame summary
      const specCopy = analysis.spectrogram.data.slice();
      self.postMessage(
        {
          type: "TRACK_READY",
          meta: {
            duration: analysis.duration,
            origSampleRate: analysis.origSampleRate,
            sampleRate: analysis.sampleRate,
            frameRateHz: analysis.frameRateHz,
            numFrames: analysis.numFrames,
            globalPeak: analysis.globalPeak,
            globalClipCount: analysis.globalClipCount,
            globalClipRatio: analysis.globalClipRatio,
          },
          waveform: {
            mins: analysis.waveform.mins.slice(),
            maxs: analysis.waveform.maxs.slice(),
            count: analysis.waveform.count,
          },
          spectrogram: {
            data: specCopy,
            rows: analysis.spectrogram.rows,
            cols: analysis.spectrogram.cols,
            minHz: analysis.spectrogram.minHz,
            maxHz: analysis.spectrogram.maxHz,
          },
          timeArray: analysis.timeArray.slice(),
          f0Array: analysis.f0Array.slice(),
          rmsDbArray: analysis.rmsDbArray.slice(),
          shrArray: analysis.shrArray.slice(),
          hnrArray: analysis.hnrArray.slice(),
        },
        [specCopy.buffer]
      );
      return;
    }

    if (msg.type === "ANALYZE_REGION") {
      if (!currentAnalysis || !currentSamples) {
        self.postMessage({ type: "ERROR", message: "Önce bir ses yükle veya kaydet." });
        return;
      }
      const { tStart, tEnd, calibration, requestId } = msg;
      const stats = aggregateRegion(currentAnalysis, currentSamples, tStart, tEnd);
      const classification = classifyRegion(stats, calibration);
      const spectrum = computeSpectrumSlice(
        currentSamples,
        currentSampleRate,
        stats.tStart,
        stats.tEnd,
        stats.medianF0 || 0
      );

      self.postMessage(
        {
          type: "REGION_READY",
          requestId,
          stats,
          classification,
          spectrum,
        },
        [spectrum.db.buffer, spectrum.envDb.buffer]
      );
      return;
    }

    if (msg.type === "SPECTRUM_AT") {
      if (!currentAnalysis || !currentSamples) return;
      const { t, f0Hint, requestId } = msg;
      const halfWin = 0.06;
      const spectrum = computeSpectrumSlice(
        currentSamples,
        currentSampleRate,
        Math.max(0, t - halfWin),
        Math.min(currentAnalysis.duration, t + halfWin),
        f0Hint || 0
      );
      self.postMessage(
        {
          type: "SPECTRUM_SLICE",
          requestId,
          spectrum,
        },
        [spectrum.db.buffer, spectrum.envDb.buffer]
      );
      return;
    }

    if (msg.type === "COMPARE_REGIONS") {
      const comparison = compareRegions(msg.baseStats, msg.currStats);
      self.postMessage({
        type: "COMPARE_READY",
        comparison,
      });
    }
  } catch (err) {
    self.postMessage({
      type: "ERROR",
      message: err?.message || String(err),
    });
  }
};

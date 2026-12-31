/**
 * VOXLAB — Main Application Controller
 * Connects AudioEngine, Web Worker DSP, ScopeRenderer, interactive region selection,
 * manual second entry, markers/calibration persistence, fatigue comparison, and keyboard shortcuts.
 */

import { AudioEngine } from "./audio.js?v=2.1";
import { ScopeRenderer } from "./renderer.js?v=2.1";
import { generateSyntheticVoice } from "./dsp/synth.js?v=2.1";

const STORAGE_KEY_CALIB = "voxlab_calibration_v1";
const STORAGE_KEY_SCALE = "voxlab_ui_scale_v1";

const $ = (id) => document.getElementById(id);

const ui = {
  statusLed: $("statusLed"),
  trackName: $("trackName"),
  btnRecord: $("btnRecord"),
  btnRecordLabel: $("btnRecordLabel"),
  fileInput: $("fileInput"),
  synthSelect: $("synthSelect"),
  btnExportWav: $("btnExportWav"),
  btnExportJson: $("btnExportJson"),
  btnScaleDown: $("btnScaleDown"),
  btnScaleUp: $("btnScaleUp"),
  scaleVal: $("scaleVal"),
  noticeBanner: $("noticeBanner"),
  noticeText: $("noticeText"),
  btnCloseNotice: $("btnCloseNotice"),
  triggerBadge: $("triggerBadge"),
  trigText: $("trigText"),
  progressStrip: $("progressStrip"),
  progressBar: $("progressBar"),
  progressLabel: $("progressLabel"),

  btnPlay: $("btnPlay"),
  btnStop: $("btnStop"),
  btnPlaySel: $("btnPlaySel"),
  btnLoop: $("btnLoop"),
  timeReadout: $("timeReadout"),
  speedSelect: $("speedSelect"),
  volumeSlider: $("volumeSlider"),
  btnZoomIn: $("btnZoomIn"),
  btnZoomOut: $("btnZoomOut"),
  btnZoomFit: $("btnZoomFit"),

  scopeViewport: $("scopeViewport"),
  baseCanvas: $("baseCanvas"),
  overlayCanvas: $("overlayCanvas"),
  spectrumCanvas: $("spectrumCanvas"),
  cursorHud: $("cursorHud"),

  selStartInput: $("selStartInput"),
  selEndInput: $("selEndInput"),
  selDelta: $("selDelta"),
  btnAnalyzeSel: $("btnAnalyzeSel"),
  btnClearSel: $("btnClearSel"),
  markerLabelInput: $("markerLabelInput"),
  markerRoleSelect: $("markerRoleSelect"),
  btnSaveMarker: $("btnSaveMarker"),

  togglePitch: $("togglePitch"),
  toggleHarmGrid: $("toggleHarmGrid"),
  toggleSubGrid: $("toggleSubGrid"),
  toggleShrTrace: $("toggleShrTrace"),
  ch1Val: $("ch1Val"),
  ch2Val: $("ch2Val"),
  ch3Val: $("ch3Val"),
  ch4Val: $("ch4Val"),

  warningsBox: $("warningsBox"),
  noteBig: $("noteBig"),
  rangeReadout: $("rangeReadout"),
  hzReadout: $("hzReadout"),
  centsReadout: $("centsReadout"),
  vibReadout: $("vibReadout"),
  centsNeedle: $("centsNeedle"),
  topNotesChips: $("topNotesChips"),
  calibBadge: $("calibBadge"),

  barChest: $("barChest"),
  barMix: $("barMix"),
  barHead: $("barHead"),
  pctChest: $("pctChest"),
  pctMix: $("pctMix"),
  pctHead: $("pctHead"),
  barBreathy: $("barBreathy"),
  barModal: $("barModal"),
  barPressed: $("barPressed"),
  pctBreathy: $("pctBreathy"),
  pctModal: $("pctModal"),
  pctPressed: $("pctPressed"),
  barClean: $("barClean"),
  barFrySub: $("barFrySub"),
  barFalseCord: $("barFalseCord"),
  barFryScream: $("barFryScream"),
  pctClean: $("pctClean"),
  pctFrySub: $("pctFrySub"),
  pctFalseCord: $("pctFalseCord"),
  pctFryScream: $("pctFryScream"),

  mH1h2Raw: $("mH1h2Raw"),
  mH1h2Corr: $("mH1h2Corr"),
  mH1a3: $("mH1a3"),
  mTilt: $("mTilt"),
  mHnr: $("mHnr"),
  mCpp: $("mCpp"),
  mShr: $("mShr"),
  mSubC: $("mSubC"),
  mTwang: $("mTwang"),
  mLfMod: $("mLfMod"),
  mJs: $("mJs"),
  mLevel: $("mLevel"),
  ap: [$("ap0"), $("ap1"), $("ap2"), $("ap3")],
  apVal: [$("ap0Val"), $("ap1Val"), $("ap2Val"), $("ap3Val")],

  evidenceList: $("evidenceList"),
  tipsList: $("tipsList"),

  markerCount: $("markerCount"),
  markerList: $("markerList"),
  calibChest: $("calibChest"),
  calibHead: $("calibHead"),
  btnResetCalib: $("btnResetCalib"),

  cmpSelectA: $("cmpSelectA"),
  cmpSelectB: $("cmpSelectB"),
  btnRunCompare: $("btnRunCompare"),
  compareResult: $("compareResult"),
};

// State
const audio = new AudioEngine();
const renderer = new ScopeRenderer(ui.baseCanvas, ui.overlayCanvas, ui.spectrumCanvas);
const worker = new Worker("./js/worker.js?v=2.1", { type: "module" });

const state = {
  track: null,
  trackLabel: "",
  selStart: 0,
  selEnd: 0,
  hoverTime: null,
  lastRegionStats: null,
  lastClassification: null,
  lastSpectrum: null,
  markers: [],
  nextMarkerId: 1,
  calibration: loadCalibration(),
  showPitch: true,
  showHarmGrid: true,
  showSubGrid: true,
  showShrTrace: false,
  rafId: 0,
  regionReqId: 0,
  dragMode: null, // "new" | "start" | "end" | null
  dragAnchor: 0,
  dragMoved: false,
};

function loadCalibration() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CALIB);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed ? parsed : null;
  } catch {
    return null;
  }
}

function saveCalibration(calib) {
  state.calibration = calib;
  try {
    if (calib) localStorage.setItem(STORAGE_KEY_CALIB, JSON.stringify(calib));
    else localStorage.removeItem(STORAGE_KEY_CALIB);
  } catch {
    // ignore quota error
  }
  renderCalibrationUI();
}

function fmtTime(sec) {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem.toFixed(2).padStart(5, "0")}`;
}

function fmtDb(v, showSign = true) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${showSign && v > 0 ? "+" : ""}${v.toFixed(1)}`;
}

function setStatus(mode, text) {
  ui.statusLed.classList.remove("rec", "busy");
  ui.triggerBadge.classList.remove("warn", "clip");
  if (mode === "rec") {
    ui.statusLed.classList.add("rec");
    ui.triggerBadge.classList.add("clip");
  } else if (mode === "busy") {
    ui.statusLed.classList.add("busy");
    ui.triggerBadge.classList.add("warn");
  } else if (mode === "warn") {
    ui.triggerBadge.classList.add("warn");
  } else if (mode === "clip") {
    ui.triggerBadge.classList.add("clip");
  }
  ui.trigText.textContent = text;
}

function showProgress(pct, label = "ANALİZ EDİLİYOR…") {
  ui.progressStrip.hidden = false;
  ui.progressBar.style.width = `${Math.round(pct * 100)}%`;
  ui.progressLabel.textContent = `${label} %${Math.round(pct * 100)}`;
}

function hideProgress() {
  ui.progressStrip.hidden = true;
}

function setControlsEnabled(enabled) {
  const els = [
    ui.btnExportWav,
    ui.btnExportJson,
    ui.btnPlay,
    ui.btnStop,
    ui.btnPlaySel,
    ui.btnLoop,
    ui.btnZoomIn,
    ui.btnZoomOut,
    ui.btnZoomFit,
    ui.selStartInput,
    ui.selEndInput,
    ui.btnAnalyzeSel,
    ui.btnClearSel,
    ui.markerLabelInput,
    ui.markerRoleSelect,
    ui.btnSaveMarker,
  ];
  for (const el of els) el.disabled = !enabled;
}

// ---------- ON-DEMAND RENDER LOOP (0% CPU/GPU WHEN IDLE) ----------
function redrawBase() {
  renderer.renderBase({
    showPitch: state.showPitch,
    showHarmonicGrid: state.showHarmGrid,
    showSubGrid: state.showSubGrid,
    showShr: state.showShrTrace,
    pitchRefF0: state.lastRegionStats?.medianF0 || 0,
  });
}

function redrawOverlay() {
  const t = audio.getCurrentTime();
  renderer.renderOverlay({
    selStart: state.selStart,
    selEnd: state.selEnd,
    markers: state.markers,
    playhead: t,
    hoverTime: state.hoverTime,
  });
  ui.timeReadout.textContent = `${fmtTime(t)} / ${fmtTime(state.track?.meta.duration || 0)}`;
}

function redrawSpectrum() {
  renderer.renderSpectrum(state.lastSpectrum, state.showSubGrid);
}

function showNotice(msg) {
  ui.noticeText.textContent = msg;
  ui.noticeBanner.hidden = false;
}

function hideNotice() {
  ui.noticeBanner.hidden = true;
}

// UI Scale (zoom-safe rem control: 85% .. 145%)
const SCALE_STEPS = [12, 13, 14, 15, 16, 18, 20];
let scalePx = (() => {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY_SCALE));
    if (SCALE_STEPS.includes(saved)) return saved;
  } catch {
    // noop
  }
  return 14;
})();

function applyUiScale(px) {
  scalePx = px;
  document.documentElement.style.setProperty("--base-px", `${px}px`);
  ui.scaleVal.textContent = `${Math.round((px / 14) * 100)}%`;
  try {
    localStorage.setItem(STORAGE_KEY_SCALE, String(px));
  } catch {
    // noop
  }
  // Redraw canvases cleanly at new dimensions
  requestAnimationFrame(() => {
    redrawBase();
    redrawOverlay();
    redrawSpectrum();
  });
}

function startLoopIfNeeded() {
  if (state.rafId) return;
  const tick = () => {
    if (audio.isRecording) {
      renderer.renderLiveMic(
        audio.liveRing,
        audio.liveRingPos,
        audio.livePeak,
        audio.liveClip,
        audio.recTotalSamples,
        audio.ctx?.sampleRate || 48000
      );
      const sec = audio.getRecordingElapsed();
      ui.timeReadout.textContent = `${fmtTime(sec)} / CANLI`;
      if (audio.liveClip) {
        setStatus("clip", "MIC CLIP! KAZANCI DÜŞÜR");
      } else if (audio.recTotalSamples > 0) {
        setStatus("rec", `KAYIT · ${(audio.recTotalSamples / 1000).toFixed(0)}k örnek (${audio.recEngine})`);
      }
      state.rafId = requestAnimationFrame(tick);
      return;
    }
    if (audio.isPlaying) {
      redrawOverlay();
      state.rafId = requestAnimationFrame(tick);
      return;
    }
    state.rafId = 0;
  };
  state.rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
}

audio.onEnded = () => {
  ui.btnPlay.textContent = "▶";
  stopLoop();
  redrawOverlay();
};

// ---------- WORKER COMMUNICATION ----------
worker.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "PROGRESS") {
    showProgress(msg.progress, "DSP ANALİZİ");
    return;
  }

  if (msg.type === "TRACK_READY") {
    hideProgress();
    state.track = msg;
    state.markers = [];
    state.lastRegionStats = null;
    state.lastClassification = null;
    state.lastSpectrum = null;
    renderMarkers();

    renderer.setTrack(msg);
    setControlsEnabled(true);

    // Pre-select entire track (or first 2.5s for long demos)
    const dur = msg.meta.duration;
    setSelection(0, Math.min(dur, dur > 12 ? 3.0 : dur), false);

    if (msg.meta.globalClipCount > 0) {
      setStatus("clip", `CLIP: ${msg.meta.globalClipCount} ÖRNEK`);
    } else {
      setStatus("ok", `SR: ${(msg.meta.origSampleRate / 1000).toFixed(1)} kHz // HAZIR`);
    }

    redrawBase();
    redrawOverlay();
    requestRegionAnalysis();
    return;
  }

  if (msg.type === "REGION_READY") {
    if (msg.requestId !== state.regionReqId) return;
    state.lastRegionStats = msg.stats;
    state.lastClassification = msg.classification;
    state.lastSpectrum = msg.spectrum;
    renderAnalysis(msg.stats, msg.classification);
    redrawBase();
    redrawOverlay();
    redrawSpectrum();
    return;
  }

  if (msg.type === "COMPARE_READY") {
    renderComparison(msg.comparison);
    return;
  }

  if (msg.type === "ERROR") {
    hideProgress();
    setStatus("warn", `HATA: ${msg.message}`);
  }
};

function submitTrackForAnalysis(samples, sampleRate, name) {
  state.trackLabel = name;
  ui.trackName.textContent = name.toUpperCase();
  ui.trackName.title = name;
  setStatus("busy", "ANALİZ ÇALIŞIYOR…");
  showProgress(0.02, "DSP ANALİZİ");

  const copy = new Float32Array(samples);
  worker.postMessage(
    { type: "ANALYZE_TRACK", samples: copy.buffer, sampleRate },
    [copy.buffer]
  );
}

function requestRegionAnalysis() {
  if (!state.track) return;
  const s = state.selStart;
  const e = state.selEnd > s + 0.02 ? state.selEnd : state.track.meta.duration;
  const reqId = ++state.regionReqId;
  worker.postMessage({
    type: "ANALYZE_REGION",
    requestId: reqId,
    tStart: s,
    tEnd: e,
    calibration: state.calibration,
  });
}

// ---------- SELECTION LOGIC (DRAG + HANDLES + MANUAL INPUT) ----------
function setSelection(start, end, autoAnalyze = true) {
  if (!state.track) return;
  const dur = state.track.meta.duration;
  const s = Math.max(0, Math.min(dur, start));
  const e = Math.max(s, Math.min(dur, end));
  state.selStart = s;
  state.selEnd = e;

  ui.selStartInput.value = s.toFixed(2);
  ui.selEndInput.value = e.toFixed(2);
  ui.selDelta.textContent = `Δ ${(e - s).toFixed(2)}s`;

  if (audio.loopEnabled) {
    audio.setLoop(true, s, e);
  }
  redrawOverlay();

  if (autoAnalyze && e - s >= 0.05) {
    requestRegionAnalysis();
  }
}

function getCanvasPointerTime(ev) {
  const rect = ui.baseCanvas.getBoundingClientRect();
  const x = ev.clientX - rect.left;
  const bounds = renderer.getPlotBounds(rect.width, rect.height);
  return { x, t: renderer.xToTime(x, bounds.plotX, bounds.plotW), bounds };
}

ui.scopeViewport.addEventListener("pointerdown", (ev) => {
  if (!state.track || audio.isRecording || ev.button !== 0) return;
  const { x, t, bounds } = getCanvasPointerTime(ev);
  if (x < bounds.plotX || x > bounds.plotX + bounds.plotW) return;

  ui.scopeViewport.setPointerCapture(ev.pointerId);
  const tolPx = 10;
  const xStart = renderer.timeToX(state.selStart, bounds.plotX, bounds.plotW);
  const xEnd = renderer.timeToX(state.selEnd, bounds.plotX, bounds.plotW);

  state.dragMoved = false;
  if (state.selEnd > state.selStart + 0.02 && Math.abs(x - xStart) <= tolPx) {
    state.dragMode = "start";
  } else if (state.selEnd > state.selStart + 0.02 && Math.abs(x - xEnd) <= tolPx) {
    state.dragMode = "end";
  } else {
    state.dragMode = "new";
    state.dragAnchor = t;
  }
});

ui.scopeViewport.addEventListener("pointermove", (ev) => {
  if (!state.track || audio.isRecording) return;
  const { x, t, bounds } = getCanvasPointerTime(ev);

  if (x >= bounds.plotX && x <= bounds.plotX + bounds.plotW) {
    state.hoverTime = t;
    // Lookup nearest f0 for live cursor HUD
    const idx = Math.min(
      state.track.timeArray.length - 1,
      Math.max(0, Math.round((t / state.track.meta.duration) * (state.track.timeArray.length - 1)))
    );
    const f0 = state.track.f0Array[idx];
    const shr = state.track.shrArray[idx];
    ui.cursorHud.hidden = false;
    ui.cursorHud.textContent = `t=${t.toFixed(2)}s · f₀=${f0 > 0 ? f0.toFixed(1) + "Hz" : "—"} · SHR=${(shr * 100).toFixed(0)}%`;

    // Cursor style hint near handles
    if (!state.dragMode && state.selEnd > state.selStart + 0.02) {
      const xStart = renderer.timeToX(state.selStart, bounds.plotX, bounds.plotW);
      const xEnd = renderer.timeToX(state.selEnd, bounds.plotX, bounds.plotW);
      ui.scopeViewport.style.cursor =
        Math.abs(x - xStart) <= 10 || Math.abs(x - xEnd) <= 10 ? "ew-resize" : "crosshair";
    }
  } else {
    state.hoverTime = null;
    ui.cursorHud.hidden = true;
  }

  if (state.dragMode) {
    state.dragMoved = true;
    if (state.dragMode === "start") {
      setSelection(Math.min(t, state.selEnd - 0.02), state.selEnd, false);
    } else if (state.dragMode === "end") {
      setSelection(state.selStart, Math.max(t, state.selStart + 0.02), false);
    } else {
      const a = Math.min(state.dragAnchor, t);
      const b = Math.max(state.dragAnchor, t);
      setSelection(a, b, false);
    }
  } else if (!audio.isPlaying) {
    redrawOverlay();
  }
});

ui.scopeViewport.addEventListener("pointerup", (ev) => {
  if (!state.track) return;
  if (state.dragMode) {
    try {
      ui.scopeViewport.releasePointerCapture(ev.pointerId);
    } catch {
      // noop
    }
    const mode = state.dragMode;
    state.dragMode = null;

    if (!state.dragMoved && mode === "new") {
      // Simple click -> seek playhead without wiping selection
      const { t } = getCanvasPointerTime(ev);
      audio.seek(t);
      redrawOverlay();
    } else if (state.selEnd - state.selStart >= 0.05) {
      audio.seek(state.selStart);
      requestRegionAnalysis();
    }
  }
});

ui.scopeViewport.addEventListener("pointerleave", () => {
  state.hoverTime = null;
  ui.cursorHud.hidden = true;
  if (!audio.isPlaying && state.track) redrawOverlay();
});

// Wheel zoom (centered on cursor) / Shift+wheel pan
ui.scopeViewport.addEventListener(
  "wheel",
  (ev) => {
    if (!state.track || audio.isRecording) return;
    ev.preventDefault();
    const dur = state.track.meta.duration;
    const span = renderer.viewEnd - renderer.viewStart;

    if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
      const shift = ((ev.deltaX || ev.deltaY) / 300) * span;
      let ns = renderer.viewStart + shift;
      let ne = renderer.viewEnd + shift;
      if (ns < 0) {
        ne -= ns;
        ns = 0;
      }
      if (ne > dur) {
        ns -= ne - dur;
        ne = dur;
      }
      renderer.viewStart = Math.max(0, ns);
      renderer.viewEnd = Math.min(dur, ne);
    } else {
      const { t } = getCanvasPointerTime(ev);
      const factor = ev.deltaY > 0 ? 1.25 : 0.8;
      const newSpan = Math.max(0.4, Math.min(dur, span * factor));
      const frac = span > 0 ? (t - renderer.viewStart) / span : 0.5;
      let ns = t - frac * newSpan;
      let ne = ns + newSpan;
      if (ns < 0) {
        ns = 0;
        ne = Math.min(dur, newSpan);
      }
      if (ne > dur) {
        ne = dur;
        ns = Math.max(0, dur - newSpan);
      }
      renderer.viewStart = ns;
      renderer.viewEnd = ne;
    }
    redrawBase();
    redrawOverlay();
  },
  { passive: false }
);

function zoomBy(factor) {
  if (!state.track) return;
  const dur = state.track.meta.duration;
  const span = renderer.viewEnd - renderer.viewStart;
  const center =
    state.selEnd > state.selStart + 0.05
      ? 0.5 * (state.selStart + state.selEnd)
      : 0.5 * (renderer.viewStart + renderer.viewEnd);
  const newSpan = Math.max(0.4, Math.min(dur, span * factor));
  let ns = Math.max(0, center - newSpan * 0.5);
  let ne = ns + newSpan;
  if (ne > dur) {
    ne = dur;
    ns = Math.max(0, dur - newSpan);
  }
  renderer.viewStart = ns;
  renderer.viewEnd = ne;
  redrawBase();
  redrawOverlay();
}

// ---------- UI EVENT BINDINGS ----------
ui.btnRecord.addEventListener("click", toggleRecording);

async function toggleRecording() {
  hideNotice();
  if (audio.isRecording) {
    stopLoop();
    ui.btnRecord.classList.remove("recording");
    ui.btnRecordLabel.textContent = "Kayıt Al";
    try {
      const res = await audio.stopRecording();
      if (res) {
        if (res.isSilent) {
          showNotice(
            "Kayıt alındı ancak ses sinyali tamamen sessiz (peak = 0). Tarayıcıda doğru mikrofonun seçili olduğunu ve işletim sisteminde mikrofonun sessize (mute) alınmadığını kontrol et."
          );
        }
        submitTrackForAnalysis(res.samples, res.sampleRate, res.name);
      } else {
        setStatus("ok", "KAYIT İPTAL");
        redrawBase();
        redrawOverlay();
      }
    } catch (err) {
      setStatus("clip", "KAYIT HATASI");
      showNotice(err?.message || String(err));
      redrawBase();
      redrawOverlay();
    }
    return;
  }

  try {
    const info = await audio.startRecording();
    ui.btnRecord.classList.add("recording");
    ui.btnRecordLabel.textContent = "Kaydı Durdur";
    const s = info?.settings || {};
    const rawFlag =
      s.echoCancellation === false &&
      s.noiseSuppression === false &&
      s.autoGainControl === false;
    const micShort = (info?.label || "MIC").slice(0, 22);
    setStatus(
      "rec",
      rawFlag
        ? `RAW · ${micShort} (${info.engine})`
        : `${micShort} (${info?.engine || "PCM"})`
    );
    if (info?.muted) {
      showNotice(`Seçilen mikrofon (${info.label}) sistem tarafından sessize (muted) alınmış görünüyor!`);
    } else if (info?.ctxState === "suspended") {
      showNotice("Tarayıcı ses motoru askıda (suspended) görünüyor. Sayfaya bir kez tıklayıp yeniden Kayıt Al'a bas.");
    }
    startLoopIfNeeded();
  } catch (err) {
    setStatus("clip", "MİKROFON HATASI");
    showNotice(err?.message || String(err));
  }
}

ui.btnCloseNotice.addEventListener("click", hideNotice);
ui.btnScaleDown.addEventListener("click", () => {
  const idx = SCALE_STEPS.indexOf(scalePx);
  if (idx > 0) applyUiScale(SCALE_STEPS[idx - 1]);
});
ui.btnScaleUp.addEventListener("click", () => {
  const idx = SCALE_STEPS.indexOf(scalePx);
  if (idx >= 0 && idx < SCALE_STEPS.length - 1) applyUiScale(SCALE_STEPS[idx + 1]);
});

ui.fileInput.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  if (!file) return;
  try {
    setStatus("busy", "DOSYA ÇÖZÜMLENİYOR…");
    const res = await audio.loadFromFile(file);
    submitTrackForAnalysis(res.samples, res.sampleRate, res.name);
  } catch (err) {
    setStatus("clip", "DOSYA OKUNAMADI");
    alert(`Ses dosyası açılamadı: ${err?.message || err}`);
  } finally {
    ui.fileInput.value = "";
  }
});

// Drag & drop audio upload anywhere on chassis
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    setStatus("busy", "DOSYA ÇÖZÜMLENİYOR…");
    const res = await audio.loadFromFile(file);
    submitTrackForAnalysis(res.samples, res.sampleRate, res.name);
  } catch (err) {
    setStatus("clip", "DOSYA OKUNAMADI");
    alert(`Ses dosyası açılamadı: ${err?.message || err}`);
  }
});

ui.synthSelect.addEventListener("change", async () => {
  const kind = ui.synthSelect.value;
  if (!kind) return;
  const label = ui.synthSelect.options[ui.synthSelect.selectedIndex].text;
  const sr = 24000;
  const samples = generateSyntheticVoice(kind, kind === "vibrato" ? 2.8 : 2.2, sr);
  await audio.loadFromMonoSamples(samples, sr, label);
  submitTrackForAnalysis(samples, sr, label);
  ui.synthSelect.value = "";
});

ui.btnExportWav.addEventListener("click", () => {
  const blob = audio.exportWavBlob();
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `voxlab-${Date.now()}.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

ui.btnExportJson.addEventListener("click", () => {
  if (!state.lastRegionStats) return;
  const payload = {
    app: "VOXLAB",
    exportedAt: new Date().toISOString(),
    track: state.trackLabel,
    stats: state.lastRegionStats,
    classification: state.lastClassification,
    calibration: state.calibration,
    markers: state.markers,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `voxlab-analiz-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Transport
ui.btnPlay.addEventListener("click", () => {
  if (!state.track) return;
  if (audio.isPlaying) {
    audio.pause();
    ui.btnPlay.textContent = "▶";
    stopLoop();
    redrawOverlay();
  } else {
    audio.play();
    ui.btnPlay.textContent = "❚❚";
    startLoopIfNeeded();
  }
});

ui.btnStop.addEventListener("click", () => {
  audio.stop();
  ui.btnPlay.textContent = "▶";
  stopLoop();
  redrawOverlay();
});

ui.btnPlaySel.addEventListener("click", () => {
  if (!state.track) return;
  const s = state.selStart;
  const e = state.selEnd > s + 0.04 ? state.selEnd : state.track.meta.duration;
  audio.playRegion(s, e, audio.loopEnabled);
  ui.btnPlay.textContent = "❚❚";
  startLoopIfNeeded();
});

ui.btnLoop.addEventListener("click", () => {
  const next = !audio.loopEnabled;
  ui.btnLoop.setAttribute("aria-pressed", String(next));
  const s = state.selStart;
  const e = state.selEnd > s + 0.04 ? state.selEnd : state.track?.meta.duration || 0;
  audio.setLoop(next, s, e);
});

ui.speedSelect.addEventListener("change", () => {
  audio.setPlaybackRate(parseFloat(ui.speedSelect.value));
});

ui.volumeSlider.addEventListener("input", () => {
  audio.setVolume(parseFloat(ui.volumeSlider.value));
});

ui.btnZoomIn.addEventListener("click", () => zoomBy(0.6));
ui.btnZoomOut.addEventListener("click", () => zoomBy(1.65));
ui.btnZoomFit.addEventListener("click", () => {
  if (!state.track) return;
  renderer.viewStart = 0;
  renderer.viewEnd = state.track.meta.duration;
  redrawBase();
  redrawOverlay();
});

// Manual selection seconds inputs
function applyManualSelection() {
  if (!state.track) return;
  const s = parseFloat(ui.selStartInput.value);
  const e = parseFloat(ui.selEndInput.value);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return;
  const lo = Math.min(s, e);
  const hi = Math.max(s, e);
  setSelection(lo, hi, true);
}

ui.selStartInput.addEventListener("change", applyManualSelection);
ui.selEndInput.addEventListener("change", applyManualSelection);
ui.btnAnalyzeSel.addEventListener("click", () => {
  applyManualSelection();
  requestRegionAnalysis();
});

ui.btnClearSel.addEventListener("click", () => {
  if (!state.track) return;
  setSelection(0, state.track.meta.duration, true);
});

// Channel toggle badges
function bindChannelToggle(btn, prop, redrawSpecToo = false) {
  btn.addEventListener("click", () => {
    state[prop] = !state[prop];
    btn.classList.toggle("active", state[prop]);
    btn.setAttribute("aria-pressed", String(state[prop]));
    redrawBase();
    if (redrawSpecToo) redrawSpectrum();
  });
}
bindChannelToggle(ui.togglePitch, "showPitch");
bindChannelToggle(ui.toggleHarmGrid, "showHarmGrid");
bindChannelToggle(ui.toggleSubGrid, "showSubGrid", true);
bindChannelToggle(ui.toggleShrTrace, "showShrTrace");

// Rack Tabs
document.querySelectorAll(".rack-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".rack-tab").forEach((t) => {
      const on = t === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tab.dataset.tab}`);
    });
  });
});

// Markers & Calibration
ui.btnSaveMarker.addEventListener("click", () => {
  if (!state.track || !state.lastRegionStats) return;
  const s = state.selStart;
  const e = state.selEnd > s + 0.04 ? state.selEnd : state.track.meta.duration;
  const role = ui.markerRoleSelect.value;
  const rawLabel = ui.markerLabelInput.value.trim();
  const roleNames = {
    free: "Aralık",
    baseline: "Referans (Önce)",
    post: "Test (Sonra)",
    chest: "Göğüs Çapası",
    head: "Kafa Çapası",
  };
  const marker = {
    id: state.nextMarkerId++,
    label: rawLabel || `${roleNames[role]} #${state.nextMarkerId - 1}`,
    role,
    tStart: s,
    tEnd: e,
    stats: structuredClone(state.lastRegionStats),
  };
  state.markers.push(marker);
  ui.markerLabelInput.value = "";

  // Auto-update personal calibration when chest/head anchor is saved!
  if (role === "chest" && marker.stats.h1h2Corr !== null) {
    saveCalibration({ ...(state.calibration || {}), chestH1H2: marker.stats.h1h2Corr });
    requestRegionAnalysis();
  } else if (role === "head" && marker.stats.h1h2Corr !== null) {
    saveCalibration({ ...(state.calibration || {}), headH1H2: marker.stats.h1h2Corr });
    requestRegionAnalysis();
  }

  renderMarkers();
  redrawOverlay();
});

ui.btnResetCalib.addEventListener("click", () => {
  saveCalibration(null);
  if (state.track) requestRegionAnalysis();
});

ui.btnRunCompare.addEventListener("click", () => {
  const idA = Number(ui.cmpSelectA.value);
  const idB = Number(ui.cmpSelectB.value);
  const mA = state.markers.find((m) => m.id === idA);
  const mB = state.markers.find((m) => m.id === idB);
  if (!mA || !mB) return;
  worker.postMessage({
    type: "COMPARE_REGIONS",
    baseStats: mA.stats,
    currStats: mB.stats,
  });
});

// Keyboard shortcuts
window.addEventListener("keydown", (ev) => {
  if (ev.target && ["INPUT", "SELECT", "TEXTAREA"].includes(ev.target.tagName)) return;
  if (ev.code === "Space") {
    ev.preventDefault();
    ui.btnPlay.click();
  } else if (ev.key === "r" || ev.key === "R") {
    ev.preventDefault();
    ui.btnRecord.click();
  } else if (ev.key === "l" || ev.key === "L") {
    ui.btnLoop.click();
  } else if (ev.key === "[" && state.track) {
    setSelection(audio.getCurrentTime(), Math.max(audio.getCurrentTime(), state.selEnd), true);
  } else if (ev.key === "]" && state.track) {
    setSelection(Math.min(state.selStart, audio.getCurrentTime()), audio.getCurrentTime(), true);
  } else if (ev.key === "Escape" && state.track) {
    ui.btnClearSel.click();
  } else if (ev.key === "+" || ev.key === "=") {
    zoomBy(0.6);
  } else if (ev.key === "-") {
    zoomBy(1.65);
  }
});

// Responsive resize (on-demand redraw)
const resizeObs = new ResizeObserver(() => {
  if (audio.isRecording) return;
  redrawBase();
  redrawOverlay();
  redrawSpectrum();
});
resizeObs.observe(ui.scopeViewport);
resizeObs.observe(ui.spectrumCanvas);

// ---------- RENDERERS FOR INSPECTOR PANEL ----------
function setBar(barEl, pctEl, val) {
  const pct = Math.round((val || 0) * 100);
  barEl.style.width = `${pct}%`;
  pctEl.textContent = `${pct}%`;
}

function renderAnalysis(stats, cls) {
  // Channel strip live summary
  ui.ch1Val.textContent = stats.medianF0 ? `${stats.medianF0.toFixed(1)} Hz (${stats.noteName})` : "— Hz";
  ui.ch2Val.textContent = `H1*−H2*: ${fmtDb(stats.h1h2Corr ?? stats.h1h2Raw)} dB`;
  ui.ch3Val.textContent = `SHR: %${Math.round((stats.shr || 0) * 100)}`;
  ui.ch4Val.textContent = `HNR: ${fmtDb(stats.hnrDb, false)} dB`;

  // Warnings
  if (cls.warnings && cls.warnings.length) {
    ui.warningsBox.hidden = false;
    ui.warningsBox.textContent = cls.warnings.join(" • ");
  } else {
    ui.warningsBox.hidden = true;
  }

  // Pitch hero
  ui.noteBig.textContent = stats.noteName || "—";
  ui.hzReadout.textContent = stats.medianF0 ? `${stats.medianF0.toFixed(1)} Hz` : "— Hz";
  ui.centsReadout.textContent = stats.medianF0
    ? `${stats.cents >= 0 ? "+" : ""}${stats.cents.toFixed(1)} cent`
    : "— cent";
  ui.rangeReadout.textContent =
    stats.minF0 && stats.maxF0
      ? `${stats.minF0.toFixed(0)}–${stats.maxF0.toFixed(0)} Hz`
      : "Aralık: —";
  ui.vibReadout.textContent = stats.vibrato?.present
    ? `${stats.vibrato.rateHz.toFixed(1)} Hz / ±${stats.vibrato.extentCents.toFixed(0)}c`
    : "Yok";

  if (stats.medianF0) {
    const clamped = Math.max(-50, Math.min(50, stats.cents));
    ui.centsNeedle.style.left = `${50 + clamped}%`;
    ui.centsNeedle.style.opacity = "1";
    ui.centsNeedle.style.background = Math.abs(clamped) < 12 ? "#E59A24" : "#F6F5F1";
  } else {
    ui.centsNeedle.style.opacity = "0";
  }

  ui.topNotesChips.innerHTML = "";
  for (const n of stats.topNotes || []) {
    const span = document.createElement("span");
    span.className = "note-chip";
    span.textContent = `${n.note} %${n.pct}`;
    ui.topNotesChips.appendChild(span);
  }

  // Probabilities
  ui.calibBadge.textContent = cls.calibrated ? "KALİBRELİ" : "VARSAYILAN";
  ui.calibBadge.classList.toggle("on", Boolean(cls.calibrated));

  if (cls.valid) {
    setBar(ui.barChest, ui.pctChest, cls.register.probs.chest);
    setBar(ui.barMix, ui.pctMix, cls.register.probs.mix);
    setBar(ui.barHead, ui.pctHead, cls.register.probs.head);

    setBar(ui.barBreathy, ui.pctBreathy, cls.phonation.probs.breathy);
    setBar(ui.barModal, ui.pctModal, cls.phonation.probs.modal);
    setBar(ui.barPressed, ui.pctPressed, cls.phonation.probs.pressed);

    setBar(ui.barClean, ui.pctClean, cls.technique.probs.clean);
    setBar(ui.barFrySub, ui.pctFrySub, cls.technique.probs.frySubharmonic);
    setBar(ui.barFalseCord, ui.pctFalseCord, cls.technique.probs.falseCord);
    setBar(ui.barFryScream, ui.pctFryScream, cls.technique.probs.fryScream);
  } else {
    for (const [b, p] of [
      [ui.barChest, ui.pctChest],
      [ui.barMix, ui.pctMix],
      [ui.barHead, ui.pctHead],
      [ui.barBreathy, ui.pctBreathy],
      [ui.barModal, ui.pctModal],
      [ui.barPressed, ui.pctPressed],
      [ui.barClean, ui.pctClean],
      [ui.barFrySub, ui.pctFrySub],
      [ui.barFalseCord, ui.pctFalseCord],
      [ui.barFryScream, ui.pctFryScream],
    ]) {
      b.style.width = "0%";
      p.textContent = "—";
    }
  }

  // Acoustic metrics
  ui.mH1h2Raw.textContent = stats.h1h2Raw !== null ? `${fmtDb(stats.h1h2Raw)} dB` : "—";
  ui.mH1h2Corr.textContent = stats.h1h2Corr !== null ? `${fmtDb(stats.h1h2Corr)} dB` : "—";
  ui.mH1a3.textContent = stats.h1a3 !== null ? `${fmtDb(stats.h1a3)} dB` : "—";
  ui.mTilt.textContent = stats.spectralTilt !== null ? `${stats.spectralTilt.toFixed(1)}` : "—";
  ui.mHnr.textContent = `${fmtDb(stats.hnrDb, false)} dB`;
  ui.mCpp.textContent = `${fmtDb(stats.cppDb, false)} dB`;
  ui.mShr.textContent = `%${(stats.shr * 100).toFixed(0)}`;
  ui.mSubC.textContent = `${fmtDb(stats.subContrastDb)} dB`;
  ui.mTwang.textContent = `${fmtDb(stats.twangDb)} dB`;
  ui.mLfMod.textContent = `%${(stats.lfModRatio * 100).toFixed(0)}`;
  ui.mJs.textContent =
    stats.jitterPct !== null
      ? `${stats.jitterPct.toFixed(2)}% / ${stats.shimmerPct !== null ? stats.shimmerPct.toFixed(1) : "—"}%`
      : "—";
  ui.mLevel.textContent = `${stats.rmsDb.toFixed(1)} / ${stats.peakDb.toFixed(1)} dB`;

  for (let i = 0; i < 4; i++) {
    const v = Math.max(0, Math.min(1, stats.aperiodicity?.[i] ?? 0));
    ui.ap[i].style.width = `${Math.round(v * 100)}%`;
    ui.ap[i].style.background = v > 0.6 ? "#C24141" : v > 0.35 ? "#E59A24" : "#B5A47A";
    ui.apVal[i].textContent = v.toFixed(2);
  }

  // Evidence & Coach tips
  ui.evidenceList.innerHTML = "";
  const evItems = cls.valid ? cls.evidence : [cls.reason];
  for (const line of evItems) {
    const li = document.createElement("li");
    li.textContent = line;
    ui.evidenceList.appendChild(li);
  }

  ui.tipsList.innerHTML = "";
  for (const tip of cls.tips || []) {
    const li = document.createElement("li");
    li.textContent = tip;
    ui.tipsList.appendChild(li);
  }
}

function renderCalibrationUI() {
  ui.calibChest.textContent =
    state.calibration?.chestH1H2 !== undefined
      ? `${fmtDb(state.calibration.chestH1H2)} dB`
      : "—";
  ui.calibHead.textContent =
    state.calibration?.headH1H2 !== undefined
      ? `${fmtDb(state.calibration.headH1H2)} dB`
      : "—";
}

function renderMarkers() {
  ui.markerCount.textContent = String(state.markers.length);
  ui.markerList.innerHTML = "";

  ui.cmpSelectA.innerHTML = "";
  ui.cmpSelectB.innerHTML = "";

  if (!state.markers.length) {
    const p = document.createElement("p");
    p.className = "help-text";
    p.textContent =
      'Henüz işaretli aralık yok. Dalga formunda sürükleyip veya manuel saniye girip "İşaretle"ye basabilirsin.';
    ui.markerList.appendChild(p);
    return;
  }

  for (const m of state.markers) {
    const optA = new Option(`${m.label} (${m.tStart.toFixed(2)}–${m.tEnd.toFixed(2)}s)`, String(m.id));
    const optB = new Option(`${m.label} (${m.tStart.toFixed(2)}–${m.tEnd.toFixed(2)}s)`, String(m.id));
    ui.cmpSelectA.add(optA);
    ui.cmpSelectB.add(optB);

    const card = document.createElement("div");
    card.className = `marker-item role-${m.role}`;

    const top = document.createElement("div");
    top.className = "marker-top";
    const title = document.createElement("span");
    title.className = "marker-title";
    title.textContent = m.label;
    const time = document.createElement("span");
    time.className = "marker-time";
    time.textContent = `${m.tStart.toFixed(2)}s → ${m.tEnd.toFixed(2)}s`;
    top.append(title, time);

    const sum = document.createElement("div");
    sum.className = "marker-summary";
    sum.textContent = `${m.stats.noteName} · HNR ${m.stats.hnrDb?.toFixed(1) ?? "—"} dB · CPP ${m.stats.cppDb?.toFixed(1) ?? "—"} dB · SHR %${Math.round((m.stats.shr || 0) * 100)}`;

    const acts = document.createElement("div");
    acts.className = "marker-actions";

    const btnJump = document.createElement("button");
    btnJump.className = "btn btn-xs";
    btnJump.textContent = "Seç & Analiz";
    btnJump.addEventListener("click", () => {
      setSelection(m.tStart, m.tEnd, true);
      audio.seek(m.tStart);
    });

    const btnPlayM = document.createElement("button");
    btnPlayM.className = "btn btn-xs";
    btnPlayM.textContent = "Çal";
    btnPlayM.addEventListener("click", () => {
      setSelection(m.tStart, m.tEnd, false);
      audio.playRegion(m.tStart, m.tEnd, false);
      ui.btnPlay.textContent = "❚❚";
      startLoopIfNeeded();
    });

    const btnDel = document.createElement("button");
    btnDel.className = "btn btn-xs";
    btnDel.textContent = "Sil";
    btnDel.addEventListener("click", () => {
      state.markers = state.markers.filter((x) => x.id !== m.id);
      renderMarkers();
      redrawOverlay();
    });

    acts.append(btnJump, btnPlayM, btnDel);
    card.append(top, sum, acts);
    ui.markerList.appendChild(card);
  }

  // Sensible default selections for comparison tab
  const baseM = state.markers.find((m) => m.role === "baseline") || state.markers[0];
  const postM = state.markers.find((m) => m.role === "post") || state.markers[state.markers.length - 1];
  if (baseM) ui.cmpSelectA.value = String(baseM.id);
  if (postM) ui.cmpSelectB.value = String(postM.id);
}

function renderComparison(cmp) {
  ui.compareResult.hidden = false;
  const rows = [
    ["HNR (dB)", cmp.dHnr, "dB", (d) => d < -1.5 ? "bad" : d > 1 ? "good" : ""],
    ["CPP (dB)", cmp.dCpp, "dB", (d) => d < -1.0 ? "bad" : d > 0.8 ? "good" : ""],
    ["Jitter (%)", cmp.dJitter, "%", (d) => d > 0.4 ? "bad" : d < -0.3 ? "good" : ""],
    ["Shimmer (%)", cmp.dShimmer, "%", (d) => d > 1.2 ? "bad" : d < -1.0 ? "good" : ""],
    ["H1*−H2* (dB)", cmp.dH1h2, "dB", () => ""],
    ["SHR (oran)", cmp.dShr !== null ? cmp.dShr * 100 : null, "%", () => ""],
    ["Twang (dB)", cmp.dTwang, "dB", () => ""],
    ["F0 Medyan", cmp.dF0, "Hz", () => ""],
  ];

  const trHtml = rows
    .map(([name, val, unit, clsFn]) => {
      const text = val === null || val === undefined ? "—" : `${val > 0 ? "+" : ""}${val.toFixed(2)} ${unit}`;
      const c = val !== null ? clsFn(val) : "";
      return `<tr><td>${name}</td><td class="${c ? "delta-" + c : ""}">${text}</td></tr>`;
    })
    .join("");

  const flagsHtml = cmp.flags?.length
    ? `<ul class="coach-list">${cmp.flags.map((f) => `<li>${f}</li>`).join("")}</ul>`
    : "";

  ui.compareResult.innerHTML = `
    <div class="verdict-box ${cmp.riskLevel}">
      <strong>${cmp.riskLevel === "high" ? "YÜKSEK RİSK" : cmp.riskLevel === "moderate" ? "ORTA RİSK" : "TEMİZ"}:</strong>
      ${cmp.verdict}
    </div>
    ${flagsHtml}
    <table class="cmp-table">
      <thead><tr><th>Metrik</th><th>Δ (B − A)</th></tr></thead>
      <tbody>${trHtml}</tbody>
    </table>
  `;
}

// Initial paint
applyUiScale(scalePx);
renderCalibrationUI();
redrawBase();
redrawSpectrum();
setStatus("ok", "RAW MIC: BEKLEMEDE");

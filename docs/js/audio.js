/**
 * Web Audio Engine:
 * - Raw unprocessed microphone recording (echoCancellation/noiseSuppression/autoGainControl = false)
 * - Direct PCM Float32 capture (no Opus compression artifacts!) via AudioWorklet (+ ScriptProcessor fallback)
 * - Audio file decoding (WAV, MP3, OGG, FLAC, M4A, WEBM)
 * - Precision sample-clock Media Player (play, pause, stop, seek, loop region, playback speed, volume)
 * - 16-bit PCM WAV exporter
 */

export function encodeWavPCM16(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // linear PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

const WORKLET_CODE = `
class RawCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stopped = false;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.stopped = true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const ch0 = input[0];
      const copy = new Float32Array(ch0.length);
      if (input.length > 1 && input[1]) {
        const ch1 = input[1];
        for (let i = 0; i < ch0.length; i++) copy[i] = 0.5 * (ch0[i] + ch1[i]);
      } else {
        copy.set(ch0);
      }
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('raw-capture-processor', RawCaptureProcessor);
`;

function mapMicError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Mikrofon izni reddedildi. Tarayıcı adres çubuğundaki kilit/mikrofon simgesinden izin verip tekrar dene.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "Sistemde kullanılabilir bir mikrofon bulunamadı. Bağlantıyı ve ses ayarlarını kontrol et.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Mikrofon başka bir uygulama tarafından kullanılıyor veya sürücü açılamadı.";
  }
  if (name === "SecurityError") {
    return "Mikrofon kaydı için güvenli bağlam (HTTPS veya localhost) gerekiyor.";
  }
  return `Mikrofon başlatılamadı: ${err?.message || name || err}`;
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.gainNode = null;
    this.buffer = null;
    this.monoSamples = null;
    this.sampleRate = 48000;
    this.duration = 0;

    // Playback clock state
    this.source = null;
    this.isPlaying = false;
    this.playbackRate = 1.0;
    this.volume = 0.9;
    this.loopEnabled = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.playheadOffset = 0; // seconds into track when paused/stopped
    this.playStartCtxTime = 0;
    this.playStartOffset = 0;
    this.onEnded = null;

    // Recording state
    this.isRecording = false;
    this.micStream = null;
    this.recSource = null;
    this.recNode = null;
    this.recSilentGain = null;
    this.recChunks = [];
    this.recTotalSamples = 0;
    this.recStartTime = 0;
    this.recSettings = null;
    this.recEngine = "";
    this.workletLoaded = false;
    this.livePeak = 0;
    this.liveRms = 0;
    this.liveClip = false;
    this.liveRing = new Float32Array(4096);
    this.liveRingPos = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      return this.ctx.resume();
    }
    return Promise.resolve();
  }

  async loadFromFile(file) {
    await this.ensureContext();
    this.stop();
    const arrBuf = await file.arrayBuffer();
    const audioBuf = await this.ctx.decodeAudioData(arrBuf.slice(0));
    this.setAudioBuffer(audioBuf);
    return {
      name: file.name,
      duration: this.duration,
      sampleRate: this.sampleRate,
      samples: this.monoSamples,
    };
  }

  async loadFromMonoSamples(samples, sampleRate, name = "Kayıt") {
    await this.ensureContext();
    this.stop();
    const buf = this.ctx.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    this.buffer = buf;
    this.monoSamples = new Float32Array(samples);
    this.sampleRate = sampleRate;
    this.duration = samples.length / sampleRate;
    this.playheadOffset = 0;
    return { name, duration: this.duration, sampleRate: this.sampleRate, samples: this.monoSamples };
  }

  setAudioBuffer(audioBuf) {
    this.buffer = audioBuf;
    this.sampleRate = audioBuf.sampleRate;
    this.duration = audioBuf.duration;
    const len = audioBuf.length;
    const ch = audioBuf.numberOfChannels;
    const mono = new Float32Array(len);
    if (ch === 1) {
      mono.set(audioBuf.getChannelData(0));
    } else {
      for (let c = 0; c < ch; c++) {
        const data = audioBuf.getChannelData(c);
        for (let i = 0; i < len; i++) mono[i] += data[i];
      }
      const inv = 1 / ch;
      for (let i = 0; i < len; i++) mono[i] *= inv;
    }
    this.monoSamples = mono;
    this.playheadOffset = 0;
  }

  getCurrentTime() {
    if (!this.isPlaying || !this.ctx) return this.playheadOffset;
    const elapsed = (this.ctx.currentTime - this.playStartCtxTime) * this.playbackRate;
    let t = this.playStartOffset + elapsed;
    if (this.loopEnabled && this.loopEnd > this.loopStart + 0.04) {
      const span = this.loopEnd - this.loopStart;
      if (t >= this.loopEnd) {
        t = this.loopStart + ((t - this.loopStart) % span);
      }
    }
    return Math.max(0, Math.min(this.duration, t));
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1.5, v));
    if (this.gainNode) this.gainNode.gain.value = this.volume;
  }

  setPlaybackRate(r) {
    const newRate = Math.max(0.5, Math.min(1.5, r));
    if (this.isPlaying) {
      const cur = this.getCurrentTime();
      this.playbackRate = newRate;
      this.playStartOffset = cur;
      this.playStartCtxTime = this.ctx.currentTime;
      if (this.source) this.source.playbackRate.value = newRate;
    } else {
      this.playbackRate = newRate;
    }
  }

  setLoop(enabled, start = 0, end = 0) {
    this.loopEnabled = Boolean(enabled);
    this.loopStart = start;
    this.loopEnd = end;
    if (this.isPlaying && this.source) {
      // Restart cleanly so native Web Audio loop bounds apply accurately
      const cur = this.getCurrentTime();
      const target =
        this.loopEnabled && end > start + 0.04 && (cur < start || cur >= end)
          ? start
          : cur;
      this.play(target);
    }
  }

  async play(startTime = null) {
    if (!this.buffer) return;
    await this.ensureContext();
    this._teardownSource();

    let offset = startTime !== null ? startTime : this.playheadOffset;
    if (this.loopEnabled && this.loopEnd > this.loopStart + 0.04) {
      if (offset < this.loopStart || offset >= this.loopEnd - 0.01) {
        offset = this.loopStart;
      }
    } else if (offset >= this.duration - 0.01) {
      offset = 0;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.playbackRate.value = this.playbackRate;
    src.connect(this.gainNode);

    if (this.loopEnabled && this.loopEnd > this.loopStart + 0.04) {
      src.loop = true;
      src.loopStart = Math.max(0, this.loopStart);
      src.loopEnd = Math.min(this.duration, this.loopEnd);
      src.start(0, Math.max(0, offset));
    } else if (startTime !== null && this.stopAtEnd) {
      const dur = Math.max(0.01, this.stopAtEnd - offset);
      src.start(0, Math.max(0, offset), dur);
    } else {
      src.start(0, Math.max(0, offset));
    }

    this.source = src;
    this.isPlaying = true;
    this.playStartOffset = Math.max(0, offset);
    this.playStartCtxTime = this.ctx.currentTime;

    src.onended = () => {
      if (this.source !== src) return;
      this.source = null;
      this.isPlaying = false;
      this.playheadOffset = this.stopAtEnd ?? this.duration;
      this.stopAtEnd = null;
      if (this.onEnded) this.onEnded();
    };
  }

  async playRegion(start, end, loop = false) {
    this.stopAtEnd = loop ? null : Math.min(this.duration, end);
    this.loopEnabled = loop;
    this.loopStart = start;
    this.loopEnd = end;
    await this.play(start);
  }

  pause() {
    if (!this.isPlaying) return;
    this.playheadOffset = this.getCurrentTime();
    this.stopAtEnd = null;
    this._teardownSource();
    this.isPlaying = false;
  }

  stop() {
    this.stopAtEnd = null;
    this._teardownSource();
    this.isPlaying = false;
    this.playheadOffset = this.loopEnabled && this.loopEnd > this.loopStart + 0.04 ? this.loopStart : 0;
  }

  seek(timeSec) {
    const t = Math.max(0, Math.min(this.duration, timeSec));
    this.playheadOffset = t;
    if (this.isPlaying) {
      this.play(t);
    }
  }

  _teardownSource() {
    if (this.source) {
      try {
        this.source.onended = null;
        this.source.stop();
        this.source.disconnect();
      } catch {
        // Ignore already stopped source
      }
      this.source = null;
    }
  }

  async startRecording() {
    if (this.isRecording) return null;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        "Tarayıcı mikrofon erişimi (getUserMedia) desteklemiyor veya güvenli bağlam (HTTPS/localhost) gerekiyor."
      );
    }

    this.stop();
    await this.ensureContext();

    // Critical for vocal harmonic/subharmonic analysis: prefer raw unprocessed mic (no AEC/NS/AGC).
    // Use `ideal` + automatic fallback so strict drivers never throw OverconstrainedError!
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: { ideal: false },
          noiseSuppression: { ideal: false },
          autoGainControl: { ideal: false },
          channelCount: { ideal: 1 },
        },
      });
    } catch (err) {
      if (err?.name === "OverconstrainedError" || err?.name === "ConstraintNotSatisfiedError") {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        throw new Error(mapMicError(err));
      }
    }

    // Some browsers suspend AudioContext while the mic permission dialog is open.
    if (this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        // continue; state checked below
      }
    }

    const track = stream.getAudioTracks()[0];
    this.recSettings = track?.getSettings ? track.getSettings() : {};
    this.micStream = stream;
    this.recChunks = [];
    this.recTotalSamples = 0;
    this.recStartTime = this.ctx.currentTime;
    this.livePeak = 0;
    this.liveRms = 0;
    this.liveClip = false;
    this.liveRing.fill(0);
    this.liveRingPos = 0;

    const src = this.ctx.createMediaStreamSource(stream);
    this.recSource = src;

    // Silent sink keeps the audio processing graph pulled on ALL browsers (Chrome/Firefox/Safari)
    // WITHOUT sending mic audio to speakers (zero feedback howl)!
    const silentGain = this.ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(this.ctx.destination);
    this.recSilentGain = silentGain;

    const onChunk = (chunk) => {
      if (!this.isRecording || !chunk || chunk.length === 0) return;
      this.recChunks.push(chunk);
      this.recTotalSamples += chunk.length;
      let pk = 0;
      let sq = 0;
      let clip = false;
      for (let i = 0; i < chunk.length; i++) {
        const v = chunk[i];
        const a = Math.abs(v);
        if (a > pk) pk = a;
        if (a >= 0.985) clip = true;
        sq += v * v;
        this.liveRing[this.liveRingPos] = v;
        this.liveRingPos = (this.liveRingPos + 1) & 4095;
      }
      this.livePeak = Math.max(pk, this.livePeak * 0.88);
      this.liveRms = Math.sqrt(sq / Math.max(1, chunk.length));
      if (clip) this.liveClip = true;
    };

    let attached = false;
    if (this.ctx.audioWorklet) {
      try {
        if (!this.workletLoaded) {
          const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          try {
            await this.ctx.audioWorklet.addModule(url);
            this.workletLoaded = true;
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        const node = new AudioWorkletNode(this.ctx, "raw-capture-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (e) => onChunk(e.data);
        src.connect(node);
        node.connect(silentGain);
        this.recNode = node;
        this.recEngine = "AudioWorklet";
        attached = true;
      } catch {
        // Fallback cleanly to ScriptProcessorNode below
      }
    }

    if (!attached) {
      const proc = this.ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (e) => {
        const inp = e.inputBuffer.getChannelData(0);
        const copy = new Float32Array(inp.length);
        copy.set(inp);
        onChunk(copy);
      };
      src.connect(proc);
      proc.connect(silentGain);
      this.recNode = proc;
      this.recEngine = "ScriptProcessor";
    }

    this.isRecording = true;
    this.recStartTime = this.ctx.currentTime;
    return {
      settings: this.recSettings,
      engine: this.recEngine,
      sampleRate: this.ctx.sampleRate,
      ctxState: this.ctx.state,
    };
  }

  getRecordingElapsed() {
    if (!this.isRecording || !this.ctx) return 0;
    return Math.max(0, this.ctx.currentTime - this.recStartTime);
  }

  async stopRecording() {
    if (!this.isRecording) return null;

    // Brief flush window so the last AudioWorklet chunk arrives before teardown
    if (this.recEngine === "AudioWorklet" && this.recNode?.port) {
      await new Promise((r) => setTimeout(r, 45));
      try {
        this.recNode.port.postMessage("stop");
      } catch {
        // noop
      }
    }

    this.isRecording = false;

    if (this.recNode) {
      try {
        this.recNode.disconnect();
        if (this.recNode.port) this.recNode.port.onmessage = null;
        if (this.recNode.onaudioprocess) this.recNode.onaudioprocess = null;
      } catch {
        // noop
      }
      this.recNode = null;
    }
    if (this.recSource) {
      try {
        this.recSource.disconnect();
      } catch {
        // noop
      }
      this.recSource = null;
    }
    if (this.recSilentGain) {
      try {
        this.recSilentGain.disconnect();
      } catch {
        // noop
      }
      this.recSilentGain = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) t.stop();
      this.micStream = null;
    }

    const total = this.recTotalSamples;
    if (total === 0) {
      this.recChunks = [];
      throw new Error(
        "Mikrofondan hiç ses örneği gelmedi (0 sample). Başka bir mikrofon seçili olabilir veya tarayıcı ses motoru askıda kalmış olabilir."
      );
    }

    const merged = new Float32Array(total);
    let pos = 0;
    for (const c of this.recChunks) {
      merged.set(c, pos);
      pos += c.length;
    }
    this.recChunks = [];

    const sr = this.ctx.sampleRate;
    const nowLabel = new Date().toLocaleTimeString("tr-TR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return this.loadFromMonoSamples(merged, sr, `Kayıt ${nowLabel}`);
  }

  exportWavBlob() {
    if (!this.monoSamples) return null;
    return encodeWavPCM16(this.monoSamples, this.sampleRate);
  }
}

class RawCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stopped = false;
    this.port.onmessage = (e) => {
      if (e.data === "stop") this.stopped = true;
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

registerProcessor("raw-capture-processor", RawCaptureProcessor);

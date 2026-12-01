// AudioWorklet: collects mono input and posts it in ~1024-sample chunks.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.n = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const ch0 = input[0];
      const nch = input.length;
      for (let i = 0; i < ch0.length; i++) {
        let v = ch0[i];
        if (nch > 1) { for (let c = 1; c < nch; c++) v += input[c][i]; v /= nch; }
        this.buf[this.n++] = v;
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(1024);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);

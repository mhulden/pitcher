// Pitch detection worker: resamples mic audio to 16 kHz and runs SwiftF0
// (via onnxruntime-web) or a YIN fallback, frame by frame (256-sample hop).

const SR = 16000;
const HOP = 256;
const LEFT_FRAMES = 11;      // left context, as in the swift-f0 package
const MAX_BACKLOG = 48;      // frames; if inference falls behind, skip ahead
const SILENCE_PEAK = 1e-5;  // near digital silence only; the user-facing "Min level" does the real gating

let ortLib = null;
let session = null;
let detector = 'swiftf0';
let lookahead = 3;
// SwiftF0's output bins span 46.875..2093.75 Hz. YIN can go lower: its 1024-sample
// window (64 ms) holds lags up to 512 samples = 31.25 Hz, so fmin may go down to 32 Hz (C1).
const SWIFT_MIN = 46.875, SWIFT_MAX = 2093.75, YIN_MIN = 32;
let fmin = SWIFT_MIN, fmax = SWIFT_MAX;
let resampler = null;

// 16 kHz sample store
let buf = new Float32Array(SR * 4);
let bufLen = 0;
let baseFrame = 0;   // frame index of buf[0]
let emitted = 0;     // next frame index to emit
let busy = false;
let perFrameMs = 0;  // measured inference cost per window frame (EMA)
let audioMsgs = 0, audioMs = 0;  // diagnostics

// ---------- Resampler: FIR low-pass + linear interpolation ----------
class Resampler {
  constructor(inRate) {
    this.inRate = inRate;
    this.step = inRate / SR;
    this.pass = inRate === SR;
    if (this.pass) return;
    const taps = 63, fc = 7200 / inRate; // normalized cutoff
    const h = new Float32Array(taps);
    const m = (taps - 1) / 2;
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - m;
      const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (taps - 1));
      h[i] = sinc * w; sum += h[i];
    }
    for (let i = 0; i < taps; i++) h[i] /= sum;
    this.h = h;
    this.hist = new Float32Array(taps - 1);
    this.pos = 0;          // fractional read position into the filtered stream (relative to prevF)
    this.prevF = 0;        // last filtered sample of the previous chunk
  }
  process(input) {
    if (this.pass) return input;
    const h = this.h, T = h.length, H = this.hist;
    // filter: concat history + input
    const x = new Float32Array(H.length + input.length);
    x.set(H); x.set(input, H.length);
    const f = new Float32Array(input.length + 1);
    f[0] = this.prevF;
    for (let n = 0; n < input.length; n++) {
      let acc = 0;
      for (let k = 0; k < T; k++) acc += h[k] * x[n + T - 1 - k];
      f[n + 1] = acc;
    }
    this.hist = x.slice(x.length - H.length);
    this.prevF = f[input.length];
    // f[0] is the sample at position 0; read positions pos, pos+step, ... < input.length
    const out = [];
    let p = this.pos;
    while (p < input.length) {
      const i = Math.floor(p), fr = p - i;
      out.push(f[i] + (f[i + 1] - f[i]) * fr);
      p += this.step;
    }
    this.pos = p - input.length;
    return Float32Array.from(out);
  }
}

function append(samples) {
  if (bufLen + samples.length > buf.length) {
    const nb = new Float32Array(Math.max(buf.length * 2, bufLen + samples.length));
    nb.set(buf.subarray(0, bufLen));
    buf = nb;
  }
  buf.set(samples, bufLen);
  bufLen += samples.length;
}

function trimTo(frame) {
  const drop = (frame - baseFrame) * HOP;
  if (drop <= 0) return;
  buf.copyWithin(0, drop, bufLen);
  bufLen -= drop;
  baseFrame = frame;
}

function frameStats(win, nFrames) {
  // per-frame peak and loudness (dB of 512 samples centred on the frame)
  const peak = new Float32Array(nFrames), db = new Float32Array(nFrames);
  const pw = new Float64Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    let pk = 0, p = 0;
    for (let i = f * HOP, e = i + HOP; i < e && i < win.length; i++) {
      const v = win[i]; const a = v < 0 ? -v : v;
      if (a > pk) pk = a; p += v * v;
    }
    peak[f] = pk; pw[f] = p;
  }
  for (let f = 0; f < nFrames; f++) {
    const p = pw[f] + (f > 0 ? pw[f - 1] : 0);
    db[f] = 20 * Math.log10(Math.max(Math.sqrt(p / 512), 1e-7));
  }
  return { peak, db };
}

// ---------- YIN ----------
function yinFrame(x, start, W) {
  const tauMin = Math.max(2, Math.floor(SR / fmax));
  const tauMax = Math.min(Math.floor(W / 2), Math.ceil(SR / Math.max(fmin, YIN_MIN)));
  const d = new Float32Array(tauMax + 2);
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let s = 0;
    for (let i = 0; i < W - tauMax - 1; i++) {
      const diff = x[start + i] - x[start + i + tau];
      s += diff * diff;
    }
    d[tau] = s;
  }
  // cumulative mean normalized difference
  const c = new Float32Array(tauMax + 2);
  c[0] = 1; let run = 0;
  for (let tau = 1; tau <= tauMax + 1; tau++) { run += d[tau]; c[tau] = run > 0 ? d[tau] * tau / run : 1; }
  let best = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (c[tau] < 0.15) { while (tau + 1 <= tauMax && c[tau + 1] < c[tau]) tau++; best = tau; break; }
  }
  if (best < 0) { // fall back to global min
    let mv = Infinity;
    for (let tau = tauMin; tau <= tauMax; tau++) if (c[tau] < mv) { mv = c[tau]; best = tau; }
  }
  const a = c[best - 1], b = c[best], e = c[best + 1];
  const den = a - 2 * b + e;
  const shift = den !== 0 ? 0.5 * (a - e) / den : 0;
  const tau = best + Math.max(-1, Math.min(1, shift));
  return { hz: SR / tau, conf: Math.max(0, Math.min(1, 1 - b)) };
}

// SwiftF0's confidence drops sharply for quiet input (peak below about -40 dBFS),
// so normalise each window to a fixed peak before inference (gain capped at +46 dB).
// Loudness gating uses the original, un-normalised level.
const TARGET_PEAK = 0.3, MAX_GAIN = 200;
function normalise(win) {
  let pk = 0;
  for (let i = 0; i < win.length; i++) { const a = win[i] < 0 ? -win[i] : win[i]; if (a > pk) pk = a; }
  if (pk < SILENCE_PEAK) return win;
  const gain = Math.min(MAX_GAIN, TARGET_PEAK / pk);
  if (gain <= 1) return win;
  const out = new Float32Array(win.length);
  for (let i = 0; i < win.length; i++) out[i] = win[i] * gain;
  return out;
}

async function runSwift(win) {
  const audio = new ortLib.Tensor('float32', normalise(win), [1, win.length]);
  const r = await session.run({
    audio,
    fmin: new ortLib.Tensor('float32', new Float32Array([Math.max(fmin, SWIFT_MIN)]), []),
    fmax: new ortLib.Tensor('float32', new Float32Array([Math.min(fmax, SWIFT_MAX)]), []),
  });
  return { hz: r.pitch.data, conf: r.confidence.data };
}

function runYin(win, nFrames, from, to) {
  const W = 1024;
  const hz = new Float32Array(nFrames), conf = new Float32Array(nFrames);
  for (let f = from; f < to; f++) {
    const centre = f * HOP + HOP / 2;
    let start = Math.round(centre - W / 2);
    start = Math.max(0, Math.min(start, win.length - W));
    if (start < 0) continue;
    const r = yinFrame(win, start, W);
    hz[f] = r.hz; conf[f] = r.conf;
  }
  return { hz, conf };
}

async function schedule() {
  if (busy) return;
  if (detector === 'swiftf0' && !session) return;
  const avail = baseFrame + Math.floor(bufLen / HOP);
  const L = detector === 'yin' ? Math.max(lookahead, 2) : lookahead;
  let last = avail - L;
  if (last <= emitted) return;
  // Adaptive batching: every run re-processes LEFT_FRAMES of context, so on a
  // slow device we wait for enough new frames that a run costs < ~60% of the
  // audio time it covers. Fast devices (perFrameMs ~0.2-0.5) run every frame.
  if (detector === 'swiftf0' && perFrameMs > 0) {
    const budget = 0.6 * 16;
    const minBatch = perFrameMs >= budget ? MAX_BACKLOG
      : Math.min(MAX_BACKLOG, Math.ceil(perFrameMs * (LEFT_FRAMES + L) / (budget - perFrameMs)));
    if (last - emitted < minBatch) return;
  }
  let skipped = 0;
  if (last - emitted > MAX_BACKLOG) { skipped = last - MAX_BACKLOG - emitted; emitted = last - MAX_BACKLOG; }
  const left = Math.max(baseFrame, emitted - (detector === 'yin' ? 3 : LEFT_FRAMES));
  const win = buf.slice((left - baseFrame) * HOP, (avail - baseFrame) * HOP);
  const nFrames = avail - left;
  busy = true;
  const t0 = performance.now();
  try {
    const from = emitted - left, to = last - left;
    const res = detector === 'yin' ? runYin(win, nFrames, from, to) : await runSwift(win);
    if (detector === 'swiftf0') {
      const pf = (performance.now() - t0) / nFrames;
      perFrameMs = perFrameMs ? 0.8 * perFrameMs + 0.2 * pf : pf;
    }
    const { peak, db } = frameStats(win, nFrames);
    const n = to - from;
    const hz = new Float32Array(n), conf = new Float32Array(n), dbo = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      hz[i] = res.hz[from + i];
      conf[i] = peak[from + i] < SILENCE_PEAK ? 0 : res.conf[from + i];
      dbo[i] = db[from + i];
    }
    postMessage({ type: 'frames', start: emitted, skipped, hz, conf, db: dbo, ms: performance.now() - t0, winFrames: nFrames, audioMsgs, audioMs },
      [hz.buffer, conf.buffer, dbo.buffer]);
    emitted = last;
    trimTo(Math.max(baseFrame, emitted - LEFT_FRAMES - 2));
  } catch (e) {
    postMessage({ type: 'error', msg: 'inference failed: ' + (e && e.message || e) });
  } finally {
    busy = false;
  }
  // more audio may have arrived meanwhile: let queued audio messages in first
  setTimeout(schedule, 0);
}

let swiftPromise = null;
function loadSwift() {
  if (!swiftPromise) swiftPromise = loadSwiftOnce().catch((e) => { swiftPromise = null; throw e; });
  return swiftPromise;
}
async function loadSwiftOnce() {
  if (session) return;
  if (!ortLib) {
    importScripts('../vendor/ort/ort.wasm.min.js');
    ortLib = self.ort;
    const base = new URL('../vendor/ort/', self.location).href;
    ortLib.env.wasm.wasmPaths = { mjs: base + 'ort-wasm-simd-threaded.jsm.js', wasm: base + 'ort-wasm-simd-threaded.wasm' };
    ortLib.env.wasm.numThreads = 1;
  }
  const resp = await fetch(new URL('../models/swiftf0.onnx', self.location));
  const bytes = new Uint8Array(await resp.arrayBuffer());
  session = await ortLib.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  // warm-up
  await session.run({
    audio: new ortLib.Tensor('float32', new Float32Array(HOP * 24), [1, HOP * 24]),
    fmin: new ortLib.Tensor('float32', new Float32Array([Math.max(fmin, SWIFT_MIN)]), []),
    fmax: new ortLib.Tensor('float32', new Float32Array([Math.min(fmax, SWIFT_MAX)]), []),
  });
}

function reset() {
  bufLen = 0; baseFrame = 0; emitted = 0;
}

onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'init') {
      resampler = new Resampler(m.sampleRate);
      reset();
      if (m.config) applyConfig(m.config);
      if (detector === 'swiftf0') {
        try { await loadSwift(); }
        catch (e) {
          postMessage({ type: 'error', msg: 'SwiftF0 failed to load, falling back to YIN: ' + (e && e.message || e) });
          detector = 'yin';
        }
      }
      postMessage({ type: 'ready', detector });
    } else if (m.type === 'preload') {
      if (m.config) applyConfig(m.config);
      if (detector === 'swiftf0') {
        try { await loadSwift(); } catch (e) { postMessage({ type: 'error', msg: 'SwiftF0 failed to load: ' + (e && e.message || e) }); }
      }
      postMessage({ type: 'loaded' });
    } else if (m.type === 'audio') {
      if (!resampler) return;
      const t0 = performance.now();
      append(resampler.process(m.data));
      audioMsgs++; audioMs += performance.now() - t0;
      schedule();
    } else if (m.type === 'config') {
      const prev = detector;
      applyConfig(m.config);
      if (detector === 'swiftf0' && !session) {
        try { await loadSwift(); } catch (e) {
          postMessage({ type: 'error', msg: 'SwiftF0 failed to load: ' + (e && e.message || e) });
          detector = 'yin';
        }
      }
      if (prev !== detector) postMessage({ type: 'ready', detector });
    } else if (m.type === 'reset') {
      reset();
    }
  } catch (e) {
    postMessage({ type: 'error', msg: String(e && e.message || e) });
  }
};

function applyConfig(c) {
  if (c.detector) detector = c.detector;
  if (c.lookahead != null) lookahead = c.lookahead | 0;
  if (c.fmin) fmin = c.fmin;
  if (c.fmax) fmax = c.fmax;
}

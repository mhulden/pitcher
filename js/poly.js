// Polyphonic mode: PitchPlease's trained detectors (vendor/pitchplease) running in an
// AudioWorklet inside Pitcher's own AudioContext. We use the engine modules directly
// rather than its create() wrapper, so the microphone picker, the audio-file input and
// the click-to-start handling stay the same as in single-note mode.
//
// The worklet posts 88 key probabilities (A0..C8) every ~11.6 ms; PolyDecoder turns
// them into the notes to show (on/off hysteresis, minimum duration, release hold).
import { MODELS, getModel, loadModel } from '../vendor/pitchplease/engine/models.js';
import { resolveKernel } from '../vendor/pitchplease/engine/kernel-load.js';
import { matchChord } from '../vendor/pitchplease/engine/music.js';

/**
 * Chord name for the sounding notes (midi numbers), or null. Uses PitchPlease's chord
 * table, but tries the bass note as the root first: its matchChord tries roots in
 * pitch-class order from C, which names E-A#-C#-G "C#dim7" and A-C-E-G "C6". Moving the
 * bass to pitch class 0 makes it the first root tried (then the notes above it, in
 * order); the result is moved back. -> {rootPc, name, abbrev}
 */
export function chordName(midis) {
  if (!midis.length) return null;
  const bass = Math.min(...midis) % 12;
  const pcs = [...new Set(midis.map((m) => (m % 12 - bass + 12) % 12))].sort((a, b) => a - b);
  if (pcs.length < 3) return null;
  const c = matchChord(pcs);
  return c && { rootPc: (c.rootPc + bass) % 12, name: c.name, abbrev: c.abbrev };
}
export const POLY_MODELS = MODELS.filter((m) => m.threshold);   // fast, piano, voice (not 'fft')
export const modelThreshold = (id) => getModel(id).threshold;

const WORKLET_URL = new URL('../vendor/pitchplease/engine/worklet.js', import.meta.url);
const LOWEST_MIDI = 21, KEYS = 88;
const READY_MS = 4000;
const added = new WeakMap();   // AudioContext -> addModule promise

/** Start fetching a model's weights and the kernel, so starting is quick. */
export function preloadPoly(id) {
  return Promise.all([loadModel(id), resolveKernel('auto', 'bytes')]);
}

/**
 * Builds the detector node in ctx. Resolves { node, kernel } once the audio thread
 * reports ready; falls back to the JavaScript kernel if the WebAssembly one fails there.
 * onFrame({t, emit, probs}) per detector frame; onStats({cpuLoad, framesPerSecond}).
 */
export async function createPolyNode(ctx, id, { onFrame, onStats, onError }) {
  if (!added.has(ctx)) added.set(ctx, ctx.audioWorklet.addModule(WORKLET_URL).catch((e) => { added.delete(ctx); throw e; }));
  let [loaded, kernel] = await Promise.all([loadModel(id), resolveKernel('auto', 'bytes'), added.get(ctx)]);
  for (;;) {
    const node = new AudioWorkletNode(ctx, 'pitchplease', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: { manifest: loaded.manifest, weights: loaded.weights, impl: kernel.choice.impl, wasmBytes: kernel.wasm },
    });
    let settle, live = false;
    const ready = new Promise((r) => { settle = r; });
    node.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'frame') onFrame(m);
      else if (m.type === 'stats') onStats?.(m);
      else if (m.type === 'ready') { live = true; settle(null); }
      else if (m.type === 'error') { if (live) onError?.(new Error(`Polyphonic detector stopped: ${m.message}`)); else settle(m.message); }
    };
    const failure = await Promise.race([ready, new Promise((r) => setTimeout(r, READY_MS, 'did not report ready in time'))]);
    if (failure === null) return { node, kernel: kernel.choice.id };
    node.port.onmessage = null; node.port.postMessage({ type: 'stop' }); node.disconnect();
    if (kernel.choice.impl === 'js') throw new Error(`Polyphonic detector failed to start: ${failure}`);
    console.warn(`[pitcher] '${kernel.choice.id}' kernel failed in the audio thread (${failure}); using the JavaScript kernel`);
    kernel = await resolveKernel('js', 'bytes');
  }
}

export function stopPolyNode(node) {
  if (!node) return;
  node.port.onmessage = null;
  try { node.port.postMessage({ type: 'stop' }); } catch {}
  node.disconnect();
}

/**
 * Probabilities -> shown notes.
 *   on / off:  a key turns on above `on` and stays on until it drops below `off`
 *   minNoteMs: a key must stay on this long before it is shown (hides blips)
 *   holdMs:    a shown key stays shown this long after it turns off (bridges dropouts,
 *              and a key that comes back within the hold continues without a new wait)
 */
export class PolyDecoder {
  constructor() { this.reset(); }
  reset() {
    this.raw = new Uint8Array(KEYS);
    this.shown = new Uint8Array(KEYS);
    this.onSince = new Float64Array(KEYS);
    this.lastOn = new Float64Array(KEYS).fill(-Infinity);
    this.prob = new Float32Array(KEYS);
  }
  /** returns the shown notes [{midi, prob}], lowest first */
  step(probs, t, p) {
    const out = [];
    for (let k = 0; k < KEYS; k++) {
      const pr = probs[k];
      const was = this.raw[k];
      const on = was ? pr > p.off : pr > p.on;
      this.raw[k] = on;
      if (on) {
        if (!was) this.onSince[k] = this.shown[k] ? -Infinity : t;   // back within the hold: no new wait
        this.lastOn[k] = t;
        this.prob[k] = pr;
        if ((t - this.onSince[k]) * 1000 >= p.minNoteMs) this.shown[k] = 1;
      } else if (this.shown[k] && (t - this.lastOn[k]) * 1000 >= p.holdMs) {
        this.shown[k] = 0;
      }
      if (this.shown[k]) out.push({ midi: k + LOWEST_MIDI, prob: this.prob[k] });
    }
    return out;
  }
}

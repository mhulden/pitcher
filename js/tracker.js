// Turns the raw 16 ms pitch frames into a steady display:
//   1. averaging window: trimmed mean of the voiced pitches over the last
//      `windowMs` (a window >= one vibrato cycle centres the vibrato),
//   2. onset reset: a sustained jump of more than `onsetCents` restarts the
//      window so new notes show up immediately instead of being averaged in,
//   3. hysteresis: the shown note only changes when the averaged pitch is
//      clearly closer (by 2 x `hysteresisCents`) to another note,
//   4. minimum duration: a different note must persist `minNoteMs` before it is
//      shown (hides passing notes during slides),
//   5. glide: the cents ball eases toward its target with time constant `glideMs`.
import { snap } from './theory.js';

export const PRESETS = {
  voice:      { windowMs: 350, hysteresisCents: 12, glideMs: 150, onsetCents: 150, minNoteMs: 60 },
  instrument: { windowMs: 60,  hysteresisCents: 10, glideMs: 40,  onsetCents: 80,  minNoteMs: 30 },
};

const ONSET_FRAMES = 3;     // jump must persist this many voiced frames
const GAP_RESET_SEC = 0.12; // an unvoiced gap this long starts a new note

/** frames: {t[], midi[] (NaN = unvoiced)} — returns averaged midi at the end, or null */
function windowMean(t, midi, end, fromT) {
  const vals = [];
  for (let i = end; i >= 0 && t[i] >= fromT; i--) if (!Number.isNaN(midi[i])) vals.push(midi[i]);
  if (!vals.length) return null;
  if (vals.length < 3) return vals.reduce((a, b) => a + b) / vals.length;
  // trimmed mean: drop glitches (e.g. octave errors) more than 150 cents from the median
  const sorted = [...vals].sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  let s = 0, n = 0;
  for (const v of vals) if (Math.abs(v - med) <= 1.5) { s += v; n++; }
  return n ? s / n : med;
}

export class Tracker {
  constructor() { this.reset(); }

  reset() {
    this.runStart = null;  // start time of the current voiced run
    this.onsetT = -Infinity; // start of the current note within the run (after a jump)
    this.note = null;      // displayed (snapped) note
    this.pending = null; this.pendingT = 0;
    this.mean = null;      // averaged midi
    this.ball = null;      // displayed cents (glided)
    this.lastRender = null;
  }

  /**
   * t, midi: full frame history (midi NaN when unvoiced). p: params + key/snap.
   * nowMs: performance.now() for glide timing.
   * Returns {note, cents, ballCents, midi} or null when not currently voiced.
   */
  update(t, midi, p, nowMs) {
    const n = t.length;
    const dt = this.lastRender == null ? 0 : Math.min(0.1, (nowMs - this.lastRender) / 1000);
    this.lastRender = nowMs;
    if (!n) return null;
    const end = n - 1;
    const isV = (i) => !Number.isNaN(midi[i]);

    // currently voiced? (one of the last 2 frames)
    let lastV = isV(end) ? end : (n > 1 && isV(end - 1) ? end - 1 : -1);
    if (lastV < 0) { this.runStart = null; return null; }

    // start of the current voiced run: walk back until an unvoiced gap > GAP_RESET_SEC
    let first = lastV, prevVT = t[lastV];
    for (let j = lastV - 1; j >= 0; j--) {
      if (prevVT - t[j] > GAP_RESET_SEC) break;
      if (isV(j)) { first = j; prevVT = t[j]; }
    }
    if (this.runStart !== t[first]) {          // a new run: new note, no hysteresis
      this.runStart = t[first];
      this.onsetT = -Infinity;
      this.note = null; this.mean = null; this.pending = null;
    }

    const W = p.windowMs / 1000;
    const from = () => Math.max(t[end] - W, this.runStart, this.onsetT);
    let mean = windowMean(t, midi, end, from());

    // onset within a run: the last ONSET_FRAMES voiced frames all sit far from the
    // running mean, on the same side -> the singer moved to a new note (legato)
    let onset = false;
    if (mean != null && this.mean != null) {
      const idx = [];
      for (let i = end; i >= 0 && idx.length < ONSET_FRAMES; i--) if (isV(i)) idx.push(i);
      const dir = Math.sign(midi[idx[0]] - this.mean);
      if (idx.length === ONSET_FRAMES &&
          idx.every((i) => Math.abs(midi[i] - this.mean) * 100 > p.onsetCents && Math.sign(midi[i] - this.mean) === dir)) {
        this.onsetT = t[idx[idx.length - 1]];
        mean = windowMean(t, midi, end, from());
        onset = true;
      }
    }
    if (mean == null) return null;
    this.mean = mean;

    // note choice: hysteresis, then minimum duration
    const cand = snap(mean, p.key, p.snap);
    if (!this.note || cand.midi === this.note.midi) {
      this.note = cand;   // fresh run shows at once (also refreshes spelling if key/snap changed)
      this.pending = null;
    } else {
      const dCur = Math.abs(mean - this.note.midi) * 100;
      const dNew = Math.abs(mean - cand.midi) * 100;
      if (onset || dCur - dNew > 2 * p.hysteresisCents) {
        if (!this.pending || this.pending.midi !== cand.midi) { this.pending = cand; this.pendingT = t[end]; }
        if ((t[end] - this.pendingT) * 1000 >= (p.minNoteMs || 0)) { this.note = cand; this.pending = null; }
      } else if (this.pending && this.pending.midi !== cand.midi) {
        this.pending = null;
      }
    }
    const cents = (mean - this.note.midi) * 100;

    // glide (jump on note change)
    if (this.ball == null || this.ballMidi !== this.note.midi || p.glideMs <= 0) this.ball = cents;
    else this.ball += (cents - this.ball) * (1 - Math.exp(-dt * 1000 / p.glideMs));
    this.ballMidi = this.note.midi;

    return { note: this.note, cents, ballCents: this.ball, midi: mean };
  }
}

/** Causal rolling mean of voiced midi over windowMs, for drawing/colouring the history.
 *  Restarts after unvoiced gaps and at note onsets (ONSET_FRAMES frames > onsetCents away). */
export function rollingMean(t, midi, windowMs, from = 0, onsetCents = Infinity) {
  const n = t.length, out = new Float64Array(n).fill(NaN);
  const W = windowMs / 1000;
  let lo = from, sum = 0, cnt = 0, lastT = -Infinity, far = 0, farStart = -1, farDir = 0;
  for (let i = from; i < n; i++) {
    if (Number.isNaN(midi[i])) continue;
    if (t[i] - lastT > GAP_RESET_SEC) { sum = 0; cnt = 0; lo = i; far = 0; }
    lastT = t[i];
    if (cnt) {
      const d = (midi[i] - sum / cnt) * 100;
      if (Math.abs(d) > onsetCents && (far === 0 || Math.sign(d) === farDir)) { if (!far++) { farStart = i; farDir = Math.sign(d); } }
      else far = 0;
      if (far === ONSET_FRAMES) {           // new note: restart the window at its first frame
        sum = 0; cnt = 0; far = 0;
        for (let j = farStart; j < i; j++) if (!Number.isNaN(midi[j])) { sum += midi[j]; cnt++; }
        lo = farStart;
      }
    }
    sum += midi[i]; cnt++;
    while (t[lo] < t[i] - W) { if (!Number.isNaN(midi[lo])) { sum -= midi[lo]; cnt--; } lo++; }
    out[i] = cnt ? sum / cnt : midi[i];
  }
  return out;
}

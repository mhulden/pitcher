import { tuningColor } from './colors.js';
import { Tracker, PRESETS, rollingMean } from './tracker.js';
import { KEYS, CLEFS, SHARP_POS, FLAT_POS, keyAlters, hzToMidi, snap, inKey, pitchName, stepOf, spellMidi, staffLineMidis } from './theory.js';

const FRAME_SEC = 256 / 16000;
const $ = (id) => document.getElementById(id);

// ---------------- settings ----------------
const DEFAULTS = {
  clef: 'treble', key: 0, snap: 'chromatic', detector: 'swiftf0', a4: 440, tol: 20,
  conf: 0.5, minDb: -60, lookahead: 3, histSec: 8, histMode: 'both', showHist: true, names: 'letters',
  response: 'voice', ...PRESETS.voice, limitRange: false, micId: '',
};
let S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('pitcher.settings') || '{}') };
if (PRESETS[S.response]) Object.assign(S, PRESETS[S.response]);  // presets may gain new fields
if ((S.settingsVersion || 1) < 2) { if (S.tol === 15) S.tol = 20; S.settingsVersion = 2; }  // old default ±15¢ -> ±20¢
const save = () => localStorage.setItem('pitcher.settings', JSON.stringify(S));

const keySel = $('key');
for (const k of KEYS) { const o = document.createElement('option'); o.value = k.k; o.textContent = k.label; keySel.append(o); }

function bindControl(id, key, parse, fmt) {
  const el = $(id);
  const out = $(id + 'Out') || (id === 'lookahead' ? $('lookOut') : id === 'histSec' ? $('histOut') : null);
  const show = () => { if (out && fmt) out.textContent = fmt(S[key]); };
  if (el.type === 'checkbox') el.checked = S[key]; else el.value = S[key];
  show();
  el.addEventListener('sync', show);
  el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
    S[key] = el.type === 'checkbox' ? el.checked : parse(el.value);
    show(); save(); onSettingsChanged(key);
  });
}
bindControl('clef', 'clef', String);
bindControl('key', 'key', Number);
bindControl('snap', 'snap', String);
bindControl('detector', 'detector', String);
bindControl('a4', 'a4', Number);
bindControl('tol', 'tol', Number);
bindControl('conf', 'conf', Number, (v) => v.toFixed(2));
bindControl('minDb', 'minDb', Number, (v) => `${v} dB`);
bindControl('lookahead', 'lookahead', Number, (v) => `${Math.round(v * FRAME_SEC * 1000)} ms`);
bindControl('windowMs', 'windowMs', Number, (v) => `${v} ms`);
bindControl('hysteresisCents', 'hysteresisCents', Number, (v) => `${v}¢`);
bindControl('glideMs', 'glideMs', Number, (v) => `${v} ms`);
bindControl('onsetCents', 'onsetCents', Number, (v) => `${v}¢`);
bindControl('minNoteMs', 'minNoteMs', Number, (v) => `${v} ms`);
bindControl('histMode', 'histMode', String);
bindControl('showHist', 'showHist', Boolean);
bindControl('names', 'names', String);
bindControl('response', 'response', String);
const RESPONSE_KEYS = ['windowMs', 'hysteresisCents', 'glideMs', 'onsetCents', 'minNoteMs'];
function syncResponseControls() {
  for (const k of RESPONSE_KEYS) { $(k).value = S[k]; $(k).dispatchEvent(new Event('sync')); }
}
bindControl('histSec', 'histSec', Number, (v) => `${v} s`);
bindControl('limitRange', 'limitRange', Boolean);

$('moreBtn').addEventListener('click', () => {
  const s = $('settings'); s.hidden = !s.hidden;
  $('moreBtn').setAttribute('aria-expanded', String(!s.hidden));
  requestAnimationFrame(resize);
});

function workerConfig() {
  const [lo, hi] = S.limitRange ? CLEFS[S.clef].fRange : [46.875, 2093.75];
  return { detector: S.detector, lookahead: S.lookahead, fmin: lo, fmax: hi };
}
function onSettingsChanged(key) {
  if (key === 'response' && PRESETS[S.response]) { Object.assign(S, PRESETS[S.response]); syncResponseControls(); save(); }
  if (RESPONSE_KEYS.includes(key) && S.response !== 'custom') {
    const P = PRESETS[S.response];
    if (!P || RESPONSE_KEYS.some((k) => P[k] !== S[k])) { S.response = 'custom'; $('response').value = 'custom'; save(); }
  }
  if (worker && ['detector', 'lookahead', 'limitRange', 'clef'].includes(key)) worker.postMessage({ type: 'config', config: workerConfig() });
}

// ---------------- status ----------------
function status(msg, err = false) { const s = $('status'); s.textContent = msg; s.className = err ? 'err' : ''; }

// ---------------- audio + worker ----------------
let ctx = null, worker = null, workletNode = null, srcNode = null, mediaStream = null, running = false;
let activeDetector = null;

// frame history: parallel arrays
const H = { t: [], hz: [], conf: [], db: [] };
let latestT = 0, latestRecv = 0, lastMs = 0, winFrames = 0;

function pushFrames(m) {
  for (let i = 0; i < m.hz.length; i++) {
    const t = (m.start + i) * FRAME_SEC;
    H.t.push(t); H.hz.push(m.hz[i]); H.conf.push(m.conf[i]); H.db.push(m.db[i]);
  }
  latestT = (m.start + m.hz.length) * FRAME_SEC;
  latestRecv = performance.now();
  lastMs = m.ms; winFrames = m.winFrames;
  // drop history older than 60 s
  const cut = latestT - 60;
  let n = 0; while (n < H.t.length && H.t[n] < cut) n++;
  if (n > 0) for (const a of Object.values(H)) a.splice(0, n);
}

let inputPeak = 0, audioSamples = 0;          // peak of recent input, for the level readout
let gotAudio = false;

function ensureWorker() {
  if (worker) return;
  worker = new Worker('js/pitch-worker.js');
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'frames') pushFrames(m);
    else if (m.type === 'loaded') { if (!running) status('Model loaded. Click “Start mic” (or load an audio file).'); }
    else if (m.type === 'ready') { activeDetector = m.detector; if (running) (mediaStream ? listeningStatus() : status(`Playing — detector: ${m.detector === 'swiftf0' ? 'SwiftF0' : 'YIN'}`)); }
    else if (m.type === 'error') { status(m.msg, true); console.error(m.msg); }
  };
}

// Load the model as soon as the page opens so starting the mic is instant.
ensureWorker();
worker.postMessage({ type: 'preload', config: workerConfig() });
status('Loading pitch model…');

let workletReady = null;
/** Must be called synchronously inside the click handler: browsers only let
 *  audio start from a user gesture, and the gesture is lost after an await. */
function makeContext() {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    workletReady = ctx.audioWorklet.addModule('js/capture-worklet.js');
    ctx.onstatechange = () => { if (running && ctx.state !== 'running') status(`Audio is ${ctx.state}. Click anywhere to resume.`, true); };
  }
  ctx.resume().catch(() => {});
}
document.addEventListener('pointerdown', () => { if (ctx && running && ctx.state !== 'running') ctx.resume(); });

async function connectPipeline() {
  await workletReady;
  for (const a of Object.values(H)) a.length = 0;
  gotAudio = false; inputPeak = 0;
  worker.postMessage({ type: 'init', sampleRate: ctx.sampleRate, config: workerConfig() });
  workletNode = new AudioWorkletNode(ctx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  workletNode.port.onmessage = (ev) => {
    const d = ev.data;
    let pk = 0; for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > pk) pk = a; }
    inputPeak = Math.max(pk, inputPeak * 0.9);
    gotAudio = true; audioSamples += d.length;
    worker.postMessage({ type: 'audio', data: d }, [d.buffer]);
  };
  const mute = ctx.createGain(); mute.gain.value = 0;
  workletNode.connect(mute).connect(ctx.destination);
}

function stopAll() {
  running = false;
  if (srcNode) { try { srcNode.stop?.(); } catch {} srcNode.disconnect(); srcNode = null; }
  if (workletNode) { workletNode.port.onmessage = null; workletNode.disconnect(); workletNode = null; }
  if (mediaStream) { mediaStream.getTracks().forEach((t) => t.stop()); mediaStream = null; }
  $('startBtn').textContent = 'Start mic'; $('startBtn').classList.remove('on');
}

function explain(e) {
  const name = e && e.name || 'Error';
  let hint = '';
  if (name === 'NotFoundError' || name === 'NotReadableError')
    hint = ' — no usable microphone. On macOS check System Settings → Privacy & Security → Microphone and enable this browser (then restart it); also check the browser’s input device.';
  else if (name === 'NotAllowedError')
    hint = ' — permission denied. Allow the microphone for this site (address-bar icon), and in macOS System Settings → Privacy & Security → Microphone.';
  return `${name}: ${e && e.message || e}${hint}`;
}

function startMic() {
  stopAll();
  if (!window.isSecureContext || !navigator.mediaDevices) {
    status(`Microphone is blocked: browsers only allow it on https:// or http://localhost, and this page is ${location.origin}. ` +
      'Use an SSH tunnel (ssh -L 8000:localhost:8000 host) and open http://localhost:8000, or run ./serve.py --https.', true);
    return;
  }
  makeContext(); // synchronously, inside the click
  status('Waiting for microphone permission…');
  let step = 'requesting microphone';
  (async () => {
    try {
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: S.micId ? { ...audio, deviceId: { exact: S.micId } } : audio });
      } catch (e) {
        if (!S.micId || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
        S.micId = ''; save();              // remembered device is gone: use the default
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio });
      }
      micLabel = mediaStream.getAudioTracks()[0]?.label || 'microphone';
      populateMics();
      step = 'starting audio';
      await connectPipeline();
      srcNode = ctx.createMediaStreamSource(mediaStream);
      srcNode.connect(workletNode);
      running = true;
      $('startBtn').textContent = 'Stop'; $('startBtn').classList.add('on');
      if (ctx.state !== 'running') status(`Audio is ${ctx.state}. Click anywhere to resume.`, true);
      else listeningStatus();
      micStartedAt = performance.now(); inputWarn = '';
      setTimeout(() => { if (running && !gotAudio) status(`No audio is arriving (audio engine: ${ctx.state}). Try clicking the page, or check the browser's input device.`, true); }, 2000);
    } catch (e) {
      console.error(e);
      status(`Could not start microphone (${step}): ${explain(e)}`, true);
      stopAll();
    }
  })();
}

let micLabel = '', micStartedAt = 0, inputWarn = '';
function listeningStatus() {
  status(`Listening on “${micLabel}” — detector: ${activeDetector === 'yin' ? 'YIN' : 'SwiftF0'}`);
}

async function populateMics() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const sel = $('micSel');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId);
  const cur = mediaStream?.getAudioTracks()[0]?.getSettings().deviceId || S.micId || '';
  sel.replaceChildren(new Option('Default microphone', ''));
  for (const d of devs) {
    if (d.deviceId === 'default' || d.deviceId === 'communications') continue;
    sel.append(new Option(d.label || `Microphone ${sel.length}`, d.deviceId));
  }
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
}
navigator.mediaDevices?.addEventListener?.('devicechange', populateMics);
populateMics();
$('micSel').addEventListener('change', () => {
  S.micId = $('micSel').value; save();
  if (running && mediaStream) startMic();
});

/** Warn when the mic delivers silence or sits below the level gate. */
function checkInput() {
  if (!running || !mediaStream || performance.now() - micStartedAt < 1500) return;
  let warn = '';
  if (inputPeak < 1e-4) {
    warn = `The microphone “${micLabel}” is delivering silence. Pick another microphone in the menu at the top, ` +
      'check macOS System Settings → Privacy & Security → Microphone for this browser, and in Chrome the device chosen at chrome://settings/content/microphone.';
  } else {
    let maxDb = -Infinity;
    for (let i = H.t.length - 1; i >= 0 && H.t[H.t.length - 1] - H.t[i] < 1.5; i--) maxDb = Math.max(maxDb, H.db[i]);
    if (maxDb > -Infinity && maxDb < S.minDb) warn = `Input is quiet (loudest ${maxDb.toFixed(0)} dB, below the ${S.minDb} dB “Min level” in Settings). Sing louder, move closer, or lower Min level.`;
  }
  if (warn !== inputWarn) { inputWarn = warn; warn ? status(warn, true) : listeningStatus(); }
}

function startFile(file) {
  stopAll();
  makeContext();
  status('Decoding file…');
  (async () => {
    try {
      await connectPipeline();
      const audio = await ctx.decodeAudioData(await file.arrayBuffer());
      const src = ctx.createBufferSource();
      src.buffer = audio;
      src.connect(workletNode);
      src.connect(ctx.destination);
      src.onended = () => { if (srcNode === src) { stopAll(); status(`Finished “${file.name}”.`); } };
      src.start();
      srcNode = src; running = true;
      $('startBtn').textContent = 'Stop'; $('startBtn').classList.add('on');
      status(`Playing “${file.name}”`);
    } catch (e) {
      console.error(e);
      status('Could not play file: ' + explain(e), true);
      stopAll();
    }
  })();
}

$('startBtn').addEventListener('click', () => (running ? (stopAll(), status('Stopped.')) : startMic()));
$('fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; });

// ---------------- derived pitch state ----------------
function voiced(i) { return H.conf[i] >= S.conf && H.db[i] >= S.minDb && H.hz[i] > 0; }

/** midi per frame, NaN when not voiced under the current gates */
function midiSeries() {
  const n = H.t.length, out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = voiced(i) ? hzToMidi(H.hz[i], S.a4) : NaN;
  return out;
}
const tracker = new Tracker();
function trackerParams() {
  return { windowMs: S.windowMs, hysteresisCents: S.hysteresisCents, glideMs: S.glideMs, onsetCents: S.onsetCents, minNoteMs: S.minNoteMs, key: S.key, snap: S.snap };
}
let lastTrack = null;
function currentMidi() { return lastTrack && lastTrack.midi; }

let held = null, heldAt = 0;

// ---------------- rendering ----------------
const canvas = $('view');
const g = canvas.getContext('2d');
let W = 0, Ht = 0, dpr = 1;
function resize() {
  const r = canvas.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  W = r.width; Ht = r.height;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(Ht * dpr);
}
window.addEventListener('resize', resize);

const COLORS = {
  ok: '#1f9d55', sharp: '#8e44ad', flat: '#d0342c', idle: '#b9b5ad',
  ink: '#1d1d1f', staff: '#2a2a2e', grid: '#ebe8e1', gridKey: '#d9d5cc', gridLine: '#a9a49a', label: '#8a867e',
};
function tuneColor(cents) { return tuningColor(cents, S.tol); }

let M = new Float64Array(0);
/** Note name with the octave as a subscript, in the current fillStyle/textBaseline. */
function drawNoteName(n, x, y, size, weight) {
  const name = pitchName(n, S.names);
  g.font = `${weight}${size}px system-ui, sans-serif`;
  g.fillText(name, x, y);
  const nx = x + g.measureText(name).width + size * 0.04;
  g.font = `${weight}${size * (size < 20 ? 0.75 : 0.5)}px system-ui, sans-serif`;  // keep small labels legible
  g.fillText(String(n.octave), nx, y + size * (g.textBaseline === 'middle' ? 0.28 : 0.12));
}

function drawHistory(x0, y0, w, h, nowT) {
  const [lo, hi] = CLEFS[S.clef].range;
  const yOf = (m) => y0 + h - ((m - lo) / (hi - lo)) * h;
  const labelW = 44;
  const px0 = x0 + labelW, pw = w - labelW;
  const staffM = new Set(staffLineMidis(S.clef));

  g.save();
  g.font = '11px system-ui, sans-serif';
  g.textBaseline = 'middle';
  let lastLabelY = Infinity;
  for (let m = Math.ceil(lo); m <= hi; m++) {
    const y = Math.round(yOf(m)) + 0.5;
    const isStaff = staffM.has(m), isKey = inKey(m, S.key);
    g.strokeStyle = isStaff ? COLORS.gridLine : isKey ? COLORS.gridKey : COLORS.grid;
    g.lineWidth = isStaff ? 1.25 : 1;
    g.setLineDash(isKey || isStaff ? [] : [2, 4]);
    g.beginPath(); g.moveTo(px0, y); g.lineTo(px0 + pw, y); g.stroke();
    const nearStaff = !isStaff && (staffM.has(m - 1) || staffM.has(m + 1)) && h / (hi - lo) < 12;
    if ((isStaff || ((isKey || m % 12 === 0) && !nearStaff)) && lastLabelY - y >= 10) {
      lastLabelY = y;
      g.fillStyle = isStaff ? COLORS.ink : COLORS.label;
      drawNoteName(spellMidi(m, S.key), x0 + 4, y, 11, '');
    }
  }
  g.setLineDash([]);

  // time ticks
  g.fillStyle = COLORS.label; g.textBaseline = 'top';
  for (let s = 1; s < S.histSec; s++) {
    const x = px0 + pw - (s / S.histSec) * pw;
    g.fillRect(Math.round(x), y0 + h - 4, 1, 4);
  }

  // pitch line(s): raw (shows vibrato) and/or averaged; colour follows the averaged tuning
  const n = H.t.length;
  const tMin = nowT - S.histSec;
  const xOf = (t) => px0 + pw - ((nowT - t) / S.histSec) * pw;
  let i0 = 0; while (i0 < n && H.t[i0] < tMin - 0.05 - S.windowMs / 1000) i0++;
  const raw = M;
  const avg = rollingMean(H.t, raw, S.windowMs, i0, S.onsetCents);
  g.beginPath(); g.rect(px0, y0, pw, h); g.clip();
  g.lineCap = 'round'; g.lineJoin = 'round';
  const line = (series, width, alpha) => {
    g.lineWidth = width; g.globalAlpha = alpha;
    let prev = null;
    for (let i = i0; i < n; i++) {
      if (H.t[i] < tMin - 0.05 || Number.isNaN(series[i])) { if (Number.isNaN(series[i])) prev = null; continue; }
      const a = avg[i];
      const p = { x: xOf(H.t[i]), y: yOf(series[i]), c: tuneColor(snap(a, S.key, S.snap).cents), t: H.t[i] };
      if (prev && p.t - prev.t < 0.05) {
        g.strokeStyle = p.c; g.beginPath(); g.moveTo(prev.x, prev.y); g.lineTo(p.x, p.y); g.stroke();
      } else {
        g.fillStyle = p.c; g.beginPath(); g.arc(p.x, p.y, width / 2, 0, Math.PI * 2); g.fill();
      }
      prev = p;
    }
    g.globalAlpha = 1;
  };
  if (S.histMode === 'raw') line(raw, 3, 1);
  else if (S.histMode === 'avg') line(avg, 3.5, 1);
  else { line(raw, 1.5, 0.45); line(avg, 3.5, 1); }
  g.restore();
}

function glyph(ch, x, y, size, color) {
  g.font = `${size}px Bravura`;
  g.fillStyle = color;
  g.textBaseline = 'alphabetic';
  g.fillText(ch, x, y);
}

const ACC_GLYPH = { '-2': '', '-1': '', '0': '', '1': '', '2': '' };

function drawStaff(x0, y0, w, h, note, color, readout) {
  const clef = CLEFS[S.clef];
  const gap = Math.min(h / 13, w / 26);   // h/13 leaves room for 3½ ledger lines (e.g. guitar low E in 8vb)
  const font = gap * 4; // SMuFL: 1 em = 4 staff spaces
  const midY = y0 + h / 2;
  const yOf = (p) => midY - (p - 4) * gap / 2;
  const left = x0 + gap * 1.2;
  const right = Math.min(x0 + w - gap * 1.2, left + gap * 15 + Math.abs(S.key) * gap);

  // staff lines
  g.strokeStyle = COLORS.staff; g.lineWidth = Math.max(1, gap * 0.08);
  for (let i = 0; i < 5; i++) {
    const y = yOf(i * 2);
    g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke();
  }
  // clef
  glyph(clef.glyph, left + gap * 0.5, yOf(clef.glyphP), font, COLORS.ink);
  // key signature
  let kx = left + gap * 3.6;
  const k = S.key;
  const pos = k > 0 ? SHARP_POS : FLAT_POS;
  for (let i = 0; i < Math.abs(k); i++) {
    glyph(k > 0 ? '' : '', kx, yOf(pos[i] + clef.keyShift), font, COLORS.ink);
    kx += gap * (k > 0 ? 1.05 : 0.95);
  }
  const noteX = Math.max(kx + gap * 3.5, (left + right) / 2);

  if (!note) return;
  let p = stepOf(note) - clef.bottomStep;
  // how many half-spaces from the middle line a notehead (±0.5 space) can sit and still fit
  const halfSpan = Math.floor((h / 2 - 0.6 * gap) / (gap / 2));
  const pMin = 4 - halfSpan, pMax = 4 + halfSpan;
  const off = p < pMin ? -1 : p > pMax ? 1 : 0;
  p = Math.max(pMin, Math.min(pMax, p));
  const headW = gap * 1.18;

  // ledger lines
  g.strokeStyle = COLORS.staff; g.lineWidth = Math.max(1.2, gap * 0.13);
  for (let lp = -2; lp >= p; lp -= 2) { const y = yOf(lp); g.beginPath(); g.moveTo(noteX - gap * 0.45, y); g.lineTo(noteX + headW + gap * 0.45, y); g.stroke(); }
  for (let lp = 10; lp <= p; lp += 2) { const y = yOf(lp); g.beginPath(); g.moveTo(noteX - gap * 0.45, y); g.lineTo(noteX + headW + gap * 0.45, y); g.stroke(); }

  // accidental
  const sigAlter = keyAlters(k)[note.letter];
  if (note.alter !== sigAlter) {
    glyph(ACC_GLYPH[note.alter], noteX - gap * 1.45, yOf(p), font, color);
  }
  // notehead + stem
  const y = yOf(p);
  glyph('', noteX, y, font, color);
  g.strokeStyle = color; g.lineWidth = Math.max(1.5, gap * 0.12);
  g.beginPath();
  if (p < 4) { const sx = noteX + headW - g.lineWidth / 2; g.moveTo(sx, y - gap * 0.15); g.lineTo(sx, y - gap * 3.5); }
  else { const sx = noteX + g.lineWidth / 2; g.moveTo(sx, y + gap * 0.15); g.lineTo(sx, y + gap * 3.5); }
  g.stroke();
  if (off) {
    g.fillStyle = color; g.font = `${gap}px system-ui`; g.textBaseline = 'middle';
    g.fillText(off > 0 ? '▲ higher' : '▼ lower', noteX + headW + gap * 0.6, yOf(p));
  }

  // readout
  if (readout) {
    const rx = right + gap * 1.5;
    if (rx < x0 + w - gap * 6) {
      g.fillStyle = color; g.textBaseline = 'alphabetic';
      drawNoteName(note, rx, midY - gap * 0.6, gap * 1.9, '600 ');
      g.font = `${gap * 0.85}px system-ui, sans-serif`;
      const c = readout.cents;
      g.fillText(`${Math.round(c) >= 0 ? '+' : '−'}${Math.abs(Math.round(c))}¢   ${readout.hz.toFixed(1)} Hz`, rx, midY + gap * 0.7);
      // cents gauge −50…+50 (wider when snapping to key)
      const range = S.snap === 'key' ? 100 : 50;
      const gw = Math.min(gap * 9, x0 + w - rx - gap), gy = midY + gap * 1.6, gh = gap * 0.35;
      // gauge background = the colour scale itself, so the colours are learnable
      const grad = g.createLinearGradient(rx, 0, rx + gw, 0);
      for (let k = 0; k <= 40; k++) grad.addColorStop(k / 40, tuneColor(-range + (2 * range * k) / 40));
      g.globalAlpha = 0.55; g.fillStyle = grad; g.fillRect(rx, gy, gw, gh); g.globalAlpha = 1;
      const tolW = (S.tol / range) * (gw / 2);
      g.fillStyle = COLORS.ink;
      g.fillRect(rx + gw / 2 - 0.5, gy - gh * 0.5, 1, gh * 2);                       // centre
      g.fillRect(Math.round(rx + gw / 2 - tolW), gy + gh, 1, gh * 0.6);              // tolerance ticks
      g.fillRect(Math.round(rx + gw / 2 + tolW), gy + gh, 1, gh * 0.6);
      const mx = rx + gw / 2 + Math.max(-1, Math.min(1, c / range)) * gw / 2;
      g.fillStyle = color; g.strokeStyle = '#fff'; g.lineWidth = 2;
      g.beginPath(); g.arc(mx, gy + gh / 2, gh * 1.1, 0, Math.PI * 2); g.fill(); g.stroke();
    }
  }
}

function frame() {
  requestAnimationFrame(frame);
  if (!W) resize();
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, Ht);

  M = midiSeries();
  const nowT = latestT + Math.min((performance.now() - latestRecv) / 1000, 0.06) * (running ? 1 : 0);
  const pad = 12;
  const histH = S.showHist ? Math.round(Ht * 0.32) : pad;   // staff only: the staff gets the full height
  if (S.showHist) {
    g.fillStyle = '#fff'; g.fillRect(pad, pad, W - 2 * pad, histH - pad);
    g.strokeStyle = '#e4e1da'; g.lineWidth = 1; g.strokeRect(pad + 0.5, pad + 0.5, W - 2 * pad - 1, histH - pad - 1);
    drawHistory(pad + 4, pad + 6, W - 2 * pad - 8, histH - pad - 12, nowT);
  }

  const r = tracker.update(H.t, M, trackerParams(), performance.now());
  lastTrack = r;
  let note = null, color = COLORS.idle, readout = null;
  if (r) {
    note = r.note; color = tuneColor(r.ballCents);
    readout = { cents: r.ballCents, hz: S.a4 * Math.pow(2, (r.note.midi + r.ballCents / 100 - 69) / 12) };
    held = { note, readout }; heldAt = performance.now();
  } else if (held && performance.now() - heldAt < 1500) {
    note = held.note; readout = held.readout; color = COLORS.idle;
  }
  drawStaff(pad, histH + 4, W - 2 * pad, Ht - histH - 8, note, color, readout);

  checkInput();
  if (running && ctx) {
    const lvl = inputPeak > 0 ? `${(20 * Math.log10(inputPeak)).toFixed(0)} dB` : '—';
    $('stats').textContent = `audio ${ctx.state} @ ${ctx.sampleRate} Hz · input ${lvl} · ` +
      `${activeDetector === 'yin' ? 'YIN' : 'SwiftF0'}` + (lastMs ? ` ${lastMs.toFixed(1)} ms/run` : '') +
      ` · lookahead ${Math.round(S.lookahead * FRAME_SEC * 1000)} ms`;
  }
}

// load music font, then start drawing
const bravura = new FontFace('Bravura', 'url(fonts/bravura.woff2)');
bravura.load().then((f) => document.fonts.add(f)).catch((e) => status('Music font failed to load: ' + e.message, true))
  .finally(() => { resize(); requestAnimationFrame(frame); });

// debug hook for automated tests
window.__pitcher = { H, get track() { return lastTrack; }, get worker() { return worker; }, get audioSamples() { return audioSamples; }, get ctx() { return ctx; }, get S() { return S; }, currentMidi };

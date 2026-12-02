import { tuningColor } from './colors.js';
import { Tracker, PRESETS, rollingMean } from './tracker.js';
import { KEYS, CLEFS, SHARP_POS, FLAT_POS, keyAlters, hzToMidi, snap, inKey, pitchName, stepOf, spellMidi, staffLineMidis, stavesOf } from './theory.js';
import { POLY_MODELS, modelThreshold, preloadPoly, createPolyNode, stopPolyNode, PolyDecoder, matchChord } from './poly.js';

const FRAME_SEC = 256 / 16000;
const $ = (id) => document.getElementById(id);

// ---------------- settings ----------------
const DEFAULTS = {
  clef: 'treble', key: 0, snap: 'chromatic', detector: 'swiftf0', a4: 440, tol: 20,
  conf: 0.5, minDb: -60, lookahead: 3, histSec: 8, histMode: 'both', showHist: true, names: 'letters',
  response: 'voice', ...PRESETS.voice, limitRange: false, micId: '',
  // polyphonic mode (PitchPlease); the clef is remembered separately per mode
  mode: 'single', polyClef: 'grand', polyModel: 'piano', ...polyThreshold('piano'), polyMinMs: 35, polyHoldMs: 80,
};
function polyThreshold(id) { const t = modelThreshold(id); return { polyOn: t.on, polyOff: t.off }; }
const poly = () => S.mode === 'poly';
/** the clef shown now */
const clefId = () => (poly() ? S.polyClef : S.clef);
let S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('pitcher.settings') || '{}') };
if (PRESETS[S.response]) Object.assign(S, PRESETS[S.response]);  // presets may gain new fields
if ((S.settingsVersion || 1) < 2) { if (S.tol === 15) S.tol = 20; S.settingsVersion = 2; }  // old default ±15¢ -> ±20¢
const save = () => localStorage.setItem('pitcher.settings', JSON.stringify(S));

const keySel = $('key');
for (const k of KEYS) { const o = document.createElement('option'); o.value = k.k; o.textContent = k.label; keySel.append(o); }
for (const m of POLY_MODELS) $('polyModel').append(new Option(`PitchPlease (${m.label})`, m.id));
const showModeControls = () => document.body.classList.toggle('poly', poly());
showModeControls();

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
bindControl('mode', 'mode', String);
// the clef menu edits the clef of the current mode
$('clef').value = clefId();
$('clef').addEventListener('change', () => { S[poly() ? 'polyClef' : 'clef'] = $('clef').value; save(); onSettingsChanged('clef'); });
bindControl('polyModel', 'polyModel', String);
bindControl('polyOn', 'polyOn', Number, (v) => v.toFixed(2));
bindControl('polyOff', 'polyOff', Number, (v) => v.toFixed(2));
bindControl('polyMinMs', 'polyMinMs', Number, (v) => `${v} ms`);
bindControl('polyHoldMs', 'polyHoldMs', Number, (v) => `${v} ms`);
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
  // single-note clef; 32 Hz is YIN's floor (C1), the worker keeps SwiftF0 at its own 46.875 Hz
  const [lo, hi] = S.limitRange ? CLEFS[S.clef].fRange : [32, 2093.75];
  return { detector: S.detector, lookahead: S.lookahead, fmin: lo, fmax: hi };
}
function onSettingsChanged(key) {
  if (key === 'response' && PRESETS[S.response]) { Object.assign(S, PRESETS[S.response]); syncResponseControls(); save(); }
  if (RESPONSE_KEYS.includes(key) && S.response !== 'custom') {
    const P = PRESETS[S.response];
    if (!P || RESPONSE_KEYS.some((k) => P[k] !== S[k])) { S.response = 'custom'; $('response').value = 'custom'; save(); }
  }
  if (worker && ['detector', 'lookahead', 'limitRange', 'clef'].includes(key)) worker.postMessage({ type: 'config', config: workerConfig() });
  if (key === 'polyOn' && S.polyOff > S.polyOn) { S.polyOff = S.polyOn; syncControl('polyOff'); save(); }
  if (key === 'polyOff' && S.polyOff > S.polyOn) { S.polyOn = S.polyOff; syncControl('polyOn'); save(); }
  if (key === 'polyModel') {
    Object.assign(S, polyThreshold(S.polyModel)); syncControl('polyOn'); syncControl('polyOff'); save();   // each model has its own operating point
    preloadPoly(S.polyModel).catch(() => {});
    if (running && poly()) rebuildPoly();
  }
  if (key === 'mode') {
    showModeControls(); requestAnimationFrame(resize);   // the header and settings change height
    $('clef').value = clefId();
    if (poly()) preloadPoly(S.polyModel).catch((e) => status(e.message, true));
    if (running) { if (mediaStream) startMic(); else { stopAll(); status('Stopped: mode changed.'); } }
  }
}
function syncControl(id) { $(id).value = S[id]; $(id).dispatchEvent(new Event('sync')); }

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

// polyphonic detector state: P holds the shown notes per detector frame
let polyNode = null, polyBuilding = null, polyStats = null, polyKernel = '';
const polyDecoder = new PolyDecoder();
const P = { t: [], notes: [] };
let polyLatestT = 0, polyRecv = 0, polyOrigin = null;
function polyFrame(m) {
  polyOrigin ??= m.startedAt;
  const t = m.startedAt - polyOrigin + m.t;
  const notes = polyDecoder.step(m.probs, t, { on: S.polyOn, off: S.polyOff, minNoteMs: S.polyMinMs, holdMs: S.polyHoldMs });
  P.t.push(t); P.notes.push(notes);
  polyLatestT = t; polyRecv = performance.now();
  if (P.t.length > 8000) { P.t.splice(0, 2000); P.notes.splice(0, 2000); }
}
function resetPoly() { P.t.length = 0; P.notes.length = 0; polyDecoder.reset(); polyOrigin = null; polyLatestT = 0; polyStats = null; }

/** Builds the PitchPlease node for the current model and connects the running source to it. */
async function buildPoly() {
  const build = createPolyNode(ctx, S.polyModel, {
    onFrame: (m) => { if (polyNode === node) polyFrame(m); },
    onStats: (m) => { polyStats = m; },
    onError: (e) => { status(e.message, true); console.error(e); },
  });
  polyBuilding = build;
  let node = null;
  const r = await build;
  if (polyBuilding !== build) { stopPolyNode(r.node); return; }   // superseded (stopped or rebuilt meanwhile)
  node = r.node; polyKernel = r.kernel;
  stopPolyNode(polyNode);
  polyNode = node;
  const mute = ctx.createGain(); mute.gain.value = 0;
  polyNode.connect(mute).connect(ctx.destination);
  if (srcNode) srcNode.connect(polyNode);
}
async function rebuildPoly() {
  status(`Switching to the ${S.polyModel} model…`);
  try { await buildPoly(); if (running) (mediaStream ? listeningStatus() : status('Playing')); }
  catch (e) { status(e.message, true); console.error(e); }
}
/** connect a new source to whichever detectors run */
function connectSource(src) {
  src.connect(workletNode);
  if (polyNode) src.connect(polyNode);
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
    else if (m.type === 'ready') { activeDetector = m.detector; if (running) (mediaStream ? listeningStatus() : status(`Playing — detector: ${detectorName()}`)); }
    else if (m.type === 'error') { status(m.msg, true); console.error(m.msg); }
  };
}

// Load the model as soon as the page opens so starting the mic is instant.
ensureWorker();
worker.postMessage({ type: 'preload', config: workerConfig() });
status('Loading pitch model…');
if (poly()) preloadPoly(S.polyModel).catch((e) => status(e.message, true));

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
    if (!poly()) worker.postMessage({ type: 'audio', data: d }, [d.buffer]);   // SwiftF0 rests in polyphonic mode
  };
  const mute = ctx.createGain(); mute.gain.value = 0;
  workletNode.connect(mute).connect(ctx.destination);
  resetPoly();
  if (poly()) { status(`Loading the ${S.polyModel} model…`); await buildPoly(); }
}

function stopAll() {
  running = false;
  if (srcNode) { try { srcNode.stop?.(); } catch {} srcNode.disconnect(); srcNode = null; }
  if (workletNode) { workletNode.port.onmessage = null; workletNode.disconnect(); workletNode = null; }
  polyBuilding = null; stopPolyNode(polyNode); polyNode = null;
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
      connectSource(srcNode);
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
function detectorName() {
  if (poly()) return `PitchPlease (${POLY_MODELS.find((m) => m.id === S.polyModel)?.label || S.polyModel})`;
  return activeDetector === 'yin' ? 'YIN' : 'SwiftF0';
}
function listeningStatus() {
  status(`Listening on “${micLabel}” — detector: ${detectorName()}`);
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
      connectSource(src);
      src.connect(ctx.destination);
      src.onended = () => { if (srcNode === src) { stopAll(); status(`Finished “${file.name}”.`); } };
      src.start();
      srcNode = src; running = true;
      $('startBtn').textContent = 'Stop'; $('startBtn').classList.add('on');
      status(`Playing “${file.name}” — detector: ${detectorName()}`);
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
  poly: '#2f6fde', ok: '#1f9d55', sharp: '#8e44ad', flat: '#d0342c', idle: '#b9b5ad',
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
  g.font = `${weight}${size * (size < 20 ? 0.75 : size < 36 ? 0.6 : 0.5)}px system-ui, sans-serif`;  // keep small labels legible
  g.fillText(String(n.octave), nx, y + size * (g.textBaseline === 'middle' ? 0.28 : 0.12));
}

function drawHistory(x0, y0, w, h, nowT) {
  const [lo, hi] = CLEFS[clefId()].range;
  const yOf = (m) => y0 + h - ((m - lo) / (hi - lo)) * h;
  const labelW = 44;
  const px0 = x0 + labelW, pw = w - labelW;
  const staffM = new Set(staffLineMidis(clefId()));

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
  if (poly()) { drawPianoRoll(px0, pw, yOf, (hi - lo) ? h / (hi - lo) : 4, nowT, lo, hi); g.restore(); return; }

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

/** Polyphonic history: one bar per shown note, darker when the model is surer. */
function drawPianoRoll(px0, pw, yOf, rowH, nowT, lo, hi) {
  const tMin = nowT - S.histSec;
  const xOf = (t) => px0 + pw - ((nowT - t) / S.histSec) * pw;
  const barH = Math.max(2, Math.min(rowH * 0.8, 10));
  const open = new Map();   // midi -> {t0, prob}
  const bar = (m, t0, t1, prob) => {
    if (m < lo - 0.5 || m > hi + 0.5) return;
    const x0 = Math.max(px0, xOf(t0)), x1 = xOf(t1);
    if (x1 <= x0) return;
    g.globalAlpha = 0.35 + 0.65 * Math.min(1, prob);
    g.fillStyle = COLORS.poly;
    g.fillRect(x0, yOf(m) - barH / 2, Math.max(1.5, x1 - x0), barH);
  };
  let i0 = 0; while (i0 < P.t.length && P.t[i0] < tMin - 0.1) i0++;
  for (let i = i0; i < P.t.length; i++) {
    const t = P.t[i], here = new Set();
    for (const n of P.notes[i]) {
      here.add(n.midi);
      const o = open.get(n.midi);
      if (o) o.prob = Math.max(o.prob, n.prob); else open.set(n.midi, { t0: t, prob: n.prob });
    }
    for (const [m, o] of open) if (!here.has(m)) { bar(m, o.t0, t, o.prob); open.delete(m); }
  }
  for (const [m, o] of open) bar(m, o.t0, Math.min(nowT, polyLatestT + 0.012), o.prob);
  g.globalAlpha = 1;
}

function glyph(ch, x, y, size, color) {
  g.font = `${size}px Bravura`;
  g.fillStyle = color;
  g.textBaseline = 'alphabetic';
  g.fillText(ch, x, y);
}

const ACC_GLYPH = { '-2': '', '-1': '', '0': '', '1': '', '2': '' };

const GLYPH = {
  brace: '', head: '', sharp: '', flat: '',
};

/**
 * Draws the staff (or the grand staff) with the key signature and the given notes.
 * items: [{note, color}]. A single item is drawn as before; several are drawn as a
 * chord per staff (shared stem, seconds side by side, staggered accidentals).
 * Returns the geometry the readout is placed with.
 */
function drawStaff(x0, y0, w, h, clefId, items, { arrows = 'text' } = {}) {
  const ids = stavesOf(clefId);
  const two = ids.length === 2;
  // single staff: h/13 leaves room for 3½ ledger lines (guitar low E in 8vb);
  // grand staff: 4 + 4 (between) + 4 spaces plus ~3½ spaces of ledger room above and below
  const gap = Math.min(h / (two ? 19 : 13), w / 26);
  const font = gap * 4; // SMuFL: 1 em = 4 staff spaces
  const midY = y0 + h / 2;
  const left = x0 + gap * (two ? 2.2 : 1.2);
  const right = Math.min(x0 + w - gap * 1.2, left + gap * 15 + Math.abs(S.key) * gap);
  const lineW = Math.max(1, gap * 0.08);
  const staves = ids.map((id, i) => {
    const sMid = two ? midY + (i === 0 ? -4 : 4) * gap : midY;
    const top = two && i === 1 ? midY : y0, bottom = two && i === 0 ? midY : y0 + h;
    return {
      id, clef: CLEFS[id], yOf: (p) => sMid - (p - 4) * gap / 2,
      // how many half-spaces a notehead (±0.5 space) can sit from the middle line and still fit
      pMin: 4 - Math.floor((bottom - sMid - 0.6 * gap) / (gap / 2)),
      pMax: 4 + Math.floor((sMid - top - 0.6 * gap) / (gap / 2)),
      items: [],
    };
  });

  // staff lines, clefs, key signatures
  g.strokeStyle = COLORS.staff; g.lineWidth = lineW;
  let kx = 0;
  for (const st of staves) {
    for (let i = 0; i < 5; i++) { const y = st.yOf(i * 2); g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke(); }
    glyph(st.clef.glyph, left + gap * 0.5, st.yOf(st.clef.glyphP), font, COLORS.ink);
    kx = left + gap * 3.6;
    const pos = S.key > 0 ? SHARP_POS : FLAT_POS;
    for (let i = 0; i < Math.abs(S.key); i++) {
      glyph(S.key > 0 ? GLYPH.sharp : GLYPH.flat, kx, st.yOf(pos[i] + st.clef.keyShift), font, COLORS.ink);
      kx += gap * (S.key > 0 ? 1.05 : 0.95);
    }
  }
  if (two) {
    const yTop = staves[0].yOf(8), yBot = staves[1].yOf(0);
    g.lineWidth = Math.max(1.2, gap * 0.12);
    g.beginPath(); g.moveTo(left, yTop); g.lineTo(left, yBot); g.stroke();       // system line
    glyph(GLYPH.brace, left - gap * 1.1, yBot, yBot - yTop, COLORS.ink);         // brace spans the system
  }
  const noteX = Math.max(kx + gap * (items.length > 1 ? 4.5 : 3.5), (left + right) / 2);
  const geo = { gap, midY, right, x0, w };
  if (!items.length) return geo;

  for (const it of items) {
    const st = two ? staves[it.note.midi >= CLEFS[clefId].split ? 0 : 1] : staves[0];
    const raw = stepOf(it.note) - st.clef.bottomStep;
    const p = Math.max(st.pMin, Math.min(st.pMax, raw));
    st.items.push({ ...it, p, off: raw < st.pMin ? -1 : raw > st.pMax ? 1 : 0 });
  }

  const headW = gap * 1.18, stemW = Math.max(1.5, gap * 0.12);
  const alters = keyAlters(S.key);
  for (const st of staves) {
    const ch = st.items.sort((a, b) => a.p - b.p);
    if (!ch.length) continue;
    const stemUp = ch.reduce((s, it) => s + it.p, 0) / ch.length < 4;
    // seconds: in a stem-up chord the upper note of a second sits right of the stem,
    // in a stem-down chord the lower one sits left of it
    const order = stemUp ? ch : [...ch].reverse();
    order.forEach((it, i) => {
      const prev = order[i - 1];
      it.shift = !!prev && Math.abs(it.p - prev.p) <= 1 && !prev.shift;
      it.x = it.shift ? noteX + (stemUp ? 1 : -1) * (headW - stemW) : noteX;
    });
    const minX = Math.min(...ch.map((it) => it.x)), maxX = Math.max(...ch.map((it) => it.x));

    // ledger lines
    g.strokeStyle = COLORS.staff; g.lineWidth = Math.max(1.2, gap * 0.13);
    const ledger = (lp, its) => {
      const xs = its.map((it) => it.x);
      const y = st.yOf(lp);
      g.beginPath(); g.moveTo(Math.min(...xs) - gap * 0.45, y); g.lineTo(Math.max(...xs) + headW + gap * 0.45, y); g.stroke();
    };
    for (let lp = -2; lp >= ch[0].p; lp -= 2) ledger(lp, ch.filter((it) => it.p <= lp + 1));
    for (let lp = 10; lp <= ch[ch.length - 1].p; lp += 2) ledger(lp, ch.filter((it) => it.p >= lp - 1));

    // accidentals (against the key signature), top to bottom, in columns that keep
    // accidentals at least a sixth apart vertically
    const cols = [];
    for (const it of [...ch].reverse()) {
      if (it.note.alter === alters[it.note.letter]) continue;
      let c = 0;
      while (cols[c] && cols[c].some((q) => Math.abs(q - it.p) < 6)) c++;
      (cols[c] ||= []).push(it.p);
      glyph(ACC_GLYPH[it.note.alter], minX - gap * 1.45 - c * gap * 1.25, st.yOf(it.p), font, it.color);
    }

    // noteheads
    for (const it of ch) glyph(GLYPH.head, it.x, st.yOf(it.p), font, it.color);
    // stem, coloured like the note at its far end
    const lo = ch[0], hi = ch[ch.length - 1];
    g.lineWidth = stemW;
    g.beginPath();
    if (stemUp) {
      const sx = (lo.shift ? minX : noteX) + headW - stemW / 2;
      g.strokeStyle = hi.color; g.moveTo(sx, st.yOf(lo.p) - gap * 0.15); g.lineTo(sx, st.yOf(hi.p) - gap * 3.5);
    } else {
      const sx = noteX + stemW / 2;
      g.strokeStyle = lo.color; g.moveTo(sx, st.yOf(hi.p) + gap * 0.15); g.lineTo(sx, st.yOf(lo.p) + gap * 3.5);
    }
    g.stroke();
    // notes beyond the room on the canvas sit at the edge with an arrow
    for (const it of ch) {
      if (!it.off) continue;
      g.fillStyle = it.color; g.font = `${gap}px system-ui`; g.textBaseline = 'middle';
      const label = it.off > 0 ? (arrows === 'text' ? '▲ higher' : '▲') : (arrows === 'text' ? '▼ lower' : '▼');
      g.fillText(label, maxX + headW + gap * 0.6, st.yOf(it.p));
    }
  }
  return geo;
}

/** Single-note readout: name, cents + Hz, and the tuning gauge. */
function drawMonoReadout(geo, note, color, readout) {
  const { gap, midY, right, x0, w } = geo;
  const rx = right + gap * 1.5;
  if (rx >= x0 + w - gap * 6) return;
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

/** Polyphonic readout: chord name (when the notes form one) and the notes, low to high. */
function drawPolyReadout(geo, notes, chord, color) {
  const { gap, midY, right, x0, w } = geo;
  const rx = right + gap * 1.5;
  const maxW = x0 + w - rx - gap * 0.5;
  if (maxW < gap * 5) return;
  g.fillStyle = color; g.textBaseline = 'alphabetic';
  if (chord) {
    const root = pitchName(spellMidi(60 + chord.rootPc, S.key), S.names);
    g.font = `600 ${gap * 1.9}px system-ui, sans-serif`;
    g.fillText(root + (S.names === 'solfege' && chord.abbrev ? ' ' : '') + chord.abbrev, rx, midY - gap * 0.6);
  }
  // note list, wrapped to the space available
  const size = gap * 1.05;
  let x = rx, y = chord ? midY + gap * 0.9 : midY + size * 0.35;
  for (const n of notes) {                       // lowest first
    const name = pitchName(n, S.names);
    g.font = `${size}px system-ui, sans-serif`;
    const nw = g.measureText(name).width;
    g.font = `${size * 0.5}px system-ui, sans-serif`;
    const ww = nw + g.measureText(String(n.octave)).width + size * 0.6;
    if (x > rx && x + ww - rx > maxW) { x = rx; y += size * 1.35; }
    drawNoteName(n, x, y, size, '');
    x += ww;
  }
}

let polyHeld = null, polyHeldAt = 0;

function frame() {
  requestAnimationFrame(frame);
  if (!W) resize();
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, Ht);

  const isPoly = poly();
  M = isPoly ? new Float64Array(0) : midiSeries();
  const [lt, lr] = isPoly ? [polyLatestT, polyRecv] : [latestT, latestRecv];
  const nowT = lt + Math.min((performance.now() - lr) / 1000, 0.06) * (running ? 1 : 0);
  const pad = 12;
  const histH = S.showHist ? Math.round(Ht * 0.32) : pad;   // staff only: the staff gets the full height
  if (S.showHist) {
    g.fillStyle = '#fff'; g.fillRect(pad, pad, W - 2 * pad, histH - pad);
    g.strokeStyle = '#e4e1da'; g.lineWidth = 1; g.strokeRect(pad + 0.5, pad + 0.5, W - 2 * pad - 1, histH - pad - 1);
    drawHistory(pad + 4, pad + 6, W - 2 * pad - 8, histH - pad - 12, nowT);
  }
  const sx = pad, sy = histH + 4, sw = W - 2 * pad, sh = Ht - histH - 8;

  if (isPoly) {
    let notes = running && P.notes.length ? P.notes[P.notes.length - 1] : [];
    let color = COLORS.poly;
    if (notes.length) { polyHeld = notes; polyHeldAt = performance.now(); }
    else if (polyHeld && performance.now() - polyHeldAt < 1500) { notes = polyHeld; color = COLORS.idle; }
    const spelled = notes.map((n) => spellMidi(n.midi, S.key));
    const pcs = [...new Set(notes.map((n) => n.midi % 12))].sort((a, b) => a - b);
    const chord = pcs.length >= 3 ? matchChord(pcs) : null;
    const geo = drawStaff(sx, sy, sw, sh, clefId(), spelled.map((note) => ({ note, color })), { arrows: 'short' });
    if (notes.length) drawPolyReadout(geo, spelled, chord, color);
  } else {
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
    const geo = drawStaff(sx, sy, sw, sh, clefId(), note ? [{ note, color }] : []);
    if (note && readout) drawMonoReadout(geo, note, color, readout);
  }

  checkInput();
  if (running && ctx) {
    const lvl = inputPeak > 0 ? `${(20 * Math.log10(inputPeak)).toFixed(0)} dB` : '—';
    $('stats').textContent = `audio ${ctx.state} @ ${ctx.sampleRate} Hz · input ${lvl} · ` + (isPoly
      ? `PitchPlease ${S.polyModel}` + (polyKernel ? ` (${polyKernel})` : '') + (polyStats ? ` · CPU ${Math.round(polyStats.cpuLoad * 100)}% of audio time` : '')
      : `${activeDetector === 'yin' ? 'YIN' : 'SwiftF0'}` + (lastMs ? ` ${lastMs.toFixed(1)} ms/run` : '') +
        ` · lookahead ${Math.round(S.lookahead * FRAME_SEC * 1000)} ms`);
  }
}

// load music font, then start drawing
const bravura = new FontFace('Bravura', 'url(fonts/bravura.woff2)');
bravura.load().then((f) => document.fonts.add(f)).catch((e) => status('Music font failed to load: ' + e.message, true))
  .finally(() => { resize(); requestAnimationFrame(frame); });

// debug hook for automated tests
window.__pitcher = { H, get track() { return lastTrack; }, get worker() { return worker; }, get audioSamples() { return audioSamples; }, get ctx() { return ctx; }, get S() { return S; }, currentMidi, P };

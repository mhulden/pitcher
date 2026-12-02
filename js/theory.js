// Music theory helpers: keys, spelling, snapping, staff positions.

export const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const NATURAL_PC = [0, 2, 4, 5, 7, 9, 11];
const SHARP_ORDER = [3, 0, 4, 1, 5, 2, 6]; // F C G D A E B (letter indices)
const FLAT_ORDER = [6, 2, 5, 1, 4, 0, 3];  // B E A D G C F

export const KEYS = [];
{
  const majors = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
  const minors = ['ab', 'eb', 'bb', 'f', 'c', 'g', 'd', 'a', 'e', 'b', 'f#', 'c#', 'g#', 'd#', 'a#'];
  for (let k = -7; k <= 7; k++) {
    const i = k + 7;
    const sig = k === 0 ? 'no ♯/♭' : (k > 0 ? `${k}♯` : `${-k}♭`);
    KEYS.push({ k, label: `${majors[i].replace('b', '♭').replace('#', '♯')} major / ${minors[i].replace(/(.)b$/, '$1♭').replace('#', '♯')} minor (${sig})` });
  }
}

/** alteration per letter index for key signature k (-7..7) */
export function keyAlters(k) {
  const a = [0, 0, 0, 0, 0, 0, 0];
  if (k > 0) for (let i = 0; i < k; i++) a[SHARP_ORDER[i]] = 1;
  if (k < 0) for (let i = 0; i < -k; i++) a[FLAT_ORDER[i]] = -1;
  return a;
}

export function hzToMidi(hz, a4 = 440) { return 69 + 12 * Math.log2(hz / a4); }

/** A spelled note: {letter (0-6), alter, octave, midi (integer)} */
function spelled(letter, alter, midi) {
  const natural = midi - alter;               // midi of the natural letter
  const octave = Math.floor(natural / 12) - 1;
  return { letter, alter, octave, midi };
}

/** Spell an integer midi note for key k (chromatic). */
export function spellMidi(midi, k) {
  const alters = keyAlters(k);
  const pc = ((midi % 12) + 12) % 12;
  // 1. diatonic in key
  for (let l = 0; l < 7; l++) if ((((NATURAL_PC[l] + alters[l]) % 12) + 12) % 12 === pc) return spelled(l, alters[l], midi);
  // 2. natural letter (will get a natural sign)
  for (let l = 0; l < 7; l++) if (NATURAL_PC[l] === pc) return spelled(l, 0, midi);
  // 3. sharp (sharp keys / C) or flat (flat keys)
  if (k >= 0) { for (let l = 0; l < 7; l++) if ((NATURAL_PC[l] + 1) % 12 === pc) return spelled(l, 1, midi); }
  else { for (let l = 0; l < 7; l++) if ((NATURAL_PC[l] + 11) % 12 === pc) return spelled(l, -1, midi); }
  return spelled(0, pc, midi); // unreachable
}

/** Diatonic midi numbers of key k for the scale. */
function keyScale(k) {
  const alters = keyAlters(k);
  return LETTERS.map((_, l) => ({ l, pc: NATURAL_PC[l] + alters[l], alter: alters[l] }));
}

/**
 * Snap a continuous midi value to the nearest note.
 * mode: 'chromatic' | 'key'. Returns spelled note + cents deviation.
 */
export function snap(m, k, mode) {
  if (mode !== 'key') {
    const midi = Math.round(m);
    return { ...spellMidi(midi, k), cents: (m - midi) * 100 };
  }
  const scale = keyScale(k);
  let best = null, bestD = Infinity;
  const base = Math.floor(m / 12) * 12;
  for (const o of [-12, 0, 12]) {
    for (const s of scale) {
      const midi = base + o + s.pc;
      const d = Math.abs(m - midi);
      if (d < bestD) { bestD = d; best = spelled(s.l, s.alter, midi); }
    }
  }
  return { ...best, cents: (m - best.midi) * 100 };
}

export function inKey(midi, k) {
  const alters = keyAlters(k);
  const pc = ((midi % 12) + 12) % 12;
  return LETTERS.some((_, l) => (((NATURAL_PC[l] + alters[l]) % 12) + 12) % 12 === pc);
}

// Fixed-Do solfège (C = Do): naturals Do Re Mi Fa Sol La Ti, and the usual
// chromatic syllables for raised (Di Ri Fi Si Li) and lowered (Ra Me Se Le Te)
// notes. Accidentals with no common syllable (E♯, F♭, B♯, C♭) keep the sign.
const SOLFEGE = ['Do', 'Re', 'Mi', 'Fa', 'Sol', 'La', 'Ti'];
const SOLFEGE_SHARP = ['Di', 'Ri', null, 'Fi', 'Si', 'Li', null];
const SOLFEGE_FLAT = [null, 'Ra', 'Me', null, 'Se', 'Le', 'Te'];
const ACC = { '-2': '𝄫', '-1': '♭', '0': '', '1': '♯', '2': '𝄪' };

/** Name without octave. names: 'letters' (C♯) or 'solfege' (Di) */
export function pitchName(n, names = 'letters') {
  if (names === 'solfege') {
    const syl = n.alter === 1 ? SOLFEGE_SHARP[n.letter] : n.alter === -1 ? SOLFEGE_FLAT[n.letter] : n.alter === 0 ? SOLFEGE[n.letter] : null;
    return syl ?? SOLFEGE[n.letter] + (ACC[n.alter] ?? '');
  }
  return LETTERS[n.letter] + (ACC[n.alter] ?? '');
}

/** Name with octave, e.g. C♯4 / Di4 */
export function noteName(n, names = 'letters') { return pitchName(n, names) + n.octave; }

/** Diatonic step index (C0 = 0) of a spelled note */
export function stepOf(n) { return n.letter + 7 * n.octave; }

export const CLEFS = {
  // bottomStep: diatonic step of the bottom staff line, in *sounding* pitch
  treble:    { bottomStep: 2 + 7 * 4, glyph: '', glyphP: 2, keyShift: 0, range: [55, 86], fRange: [150, 1400] },
  treble8vb: { bottomStep: 2 + 7 * 3, glyph: '', glyphP: 2, keyShift: 0, range: [38, 77], fRange: [70, 1000] },  // guitar: E2 (40) .. E5 (76)
  bass:      { bottomStep: 4 + 7 * 2, glyph: '', glyphP: 6, keyShift: -2, range: [36, 66], fRange: [50, 500] },
  // bass guitar / double bass: written an octave above sounding. Open strings E1 A1 D2 G2
  // sit on the first ledger line below, the bottom space, the middle line and the top space.
  bass8vb:   { bottomStep: 4 + 7 * 1, glyph: '', glyphP: 6, keyShift: -2, range: [24, 55], fRange: [32, 400] },
  // grand staff: treble over bass; notes from middle C up go on the treble staff
  grand:     { staves: ['treble', 'bass'], split: 60, range: [33, 89], fRange: [32, 1400] },
};

/** ids of the single-staff clefs a clef id is drawn with */
export const stavesOf = (clef) => CLEFS[clef].staves || [clef];

// staff positions (0 = bottom line, step of 1 = line/space) of key signature accidentals, treble
export const SHARP_POS = [8, 5, 9, 6, 3, 7, 4];
export const FLAT_POS = [4, 7, 3, 6, 2, 5, 1];

/** midi numbers sitting on the five staff lines of a clef */
export function staffLineMidis(clef) {
  if (CLEFS[clef].staves) return CLEFS[clef].staves.flatMap(staffLineMidis);
  const c = CLEFS[clef];
  const out = [];
  for (let i = 0; i < 5; i++) {
    const step = c.bottomStep + 2 * i;
    const letter = step % 7, octave = Math.floor(step / 7);
    out.push(12 * (octave + 1) + NATURAL_PC[letter]);
  }
  return out;
}

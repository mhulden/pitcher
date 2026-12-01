// Continuous tuning colour scale, interpolated in OKLCH (perceptually even).
//
//   flat  ── red ── orange/yellow-green ── GREEN ── teal/blue ── purple ── sharp
//
// Inside ±tol the colour stays mostly green and only picks up a tint toward the
// edge (at ±tol it is ~30% of the way to red/purple); past the tolerance it
// keeps blending until it is fully red/purple at tol + FULL_EXTRA cents.

const GREEN  = { L: 0.62, C: 0.17, H: 148 };
const RED    = { L: 0.58, C: 0.21, H: 27 };
const PURPLE = { L: 0.53, C: 0.20, H: 308 };
const FULL_EXTRA = 30;   // cents beyond tol where the colour is fully red/purple
const EDGE_MIX = 0.3;    // how far toward red/purple the colour is at exactly ±tol

function oklchToRgb({ L, C, H }) {
  // reduce chroma until the colour fits in sRGB
  for (let c = C; c >= 0; c -= 0.002) {
    const h = (H * Math.PI) / 180;
    const a = c * Math.cos(h), b = c * Math.sin(h);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
    const lin = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (lin.every((v) => v >= -1e-4 && v <= 1 + 1e-4)) {
      return lin.map((v) => {
        v = Math.min(1, Math.max(0, v));
        return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
      });
    }
  }
  return [128, 128, 128];
}

function mixLch(p, q, t) {
  let dh = q.H - p.H;
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;
  // dip the chroma mid-way so the hue sweep (yellow on the flat side, blue on the
  // sharp side) stays muted instead of flashing a separate, saturated colour
  const C = p.C + (q.C - p.C) * t - 0.06 * Math.sin(Math.PI * t);
  return { L: p.L + (q.L - p.L) * t, C, H: (p.H + dh * t + 360) % 360 };
}

/** 0 (pure green) … 1 (fully red/purple) for a deviation of |cents| */
export function mixAmount(absCents, tol) {
  if (absCents <= tol) return EDGE_MIX * (absCents / tol) ** 2;
  const u = Math.min(1, (absCents - tol) / FULL_EXTRA);
  return EDGE_MIX + (1 - EDGE_MIX) * u * (2 - u);   // ease-out
}

const cache = new Map();
/** CSS colour for a deviation in cents (negative = flat), memoised per 0.5¢. */
export function tuningColor(cents, tol) {
  const key = tol + ':' + Math.round(Math.max(-200, Math.min(200, cents)) * 2);
  let v = cache.get(key);
  if (!v) {
    const c = Math.round(cents * 2) / 2;
    const t = mixAmount(Math.abs(c), tol);
    const rgb = oklchToRgb(mixLch(GREEN, c < 0 ? RED : PURPLE, t));
    v = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    if (cache.size > 5000) cache.clear();
    cache.set(key, v);
  }
  return v;
}

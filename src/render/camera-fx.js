/**
 * MASH — camera and starfield modulation.
 *
 * PURE by contract: no WebGL, no DOM, and above all **no `Math.random` and no clock reads**. Every
 * input is injected (`state`, time in ms, an optional rng stream), so two runs with the same seed
 * and the same frame script produce identical shake — which is what makes DESIGN's replay promise
 * testable and what lets `node --test tools/render.test.mjs` assert on shake without a GPU.
 *
 * **All time here is milliseconds** (agreed with #4: one unit across the codebase, `HYPE_HALF_LIFE_MS`
 * and friends are ms, and `dt` is ms). The few places that need a seconds-scale frequency divide
 * once, at the top, and say so.
 *
 * What lives here and why it is split out of `three-scene.js`: these are the functions that carry
 * two acceptance checks of their own — "camera shake is off in calm mode" and "the warp starfield
 * scales with hype". Inside the renderer they would be lines of matrix math next to a draw call,
 * untestable without a context. Here they are pure numbers.
 */

/** Shake amplitude and frequency, in world units and Hz. Modest: this is a toddler's toy, not a
 *  shooter, and a shaking camera on a tablet is the fastest way to make someone ill. */
const SHAKE_AMP = 0.055;
const SHAKE_FREQ_HZ = 17;
const SHAKE_FREQ_RATIO = 1.618; /* second axis uses the golden ratio so the two never pulse together */

/** Warp: starfield stretch at hype 0 and at hype 1. Never zero at rest — DESIGN says the show is
 *  never static, so the stars always drift a little. */
const WARP_MIN = 0.12;
const WARP_MAX = 1.0;

/** Zoom pulse: FOV kick on big combos, as a fraction of the base FOV. */
const ZOOM_MAX = 0.06;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Deterministic pseudo-noise in [-1,1] from two integers. Hashed rather than sinusoidal so it does
 * not depend on float behaviour across engines, and cheap enough to call four times a frame.
 * Same inputs, same output, everywhere — no `Math.random` anywhere in this file.
 */
function noise1(i, salt) {
  let h = (i * 374761393 + salt * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177 | 0;
  h = h ^ (h >>> 16);
  return ((h >>> 0) / 2147483648) - 1;
}

/**
 * Camera shake offset for this frame. Exactly zero when `state.calm` is true — not "smaller",
 * *zero*, for every `t` — because calm mode exists for photosensitivity and vestibular safety and
 * "mostly still" is not a promise we can make about a child watching a screen.
 *
 * @param {{hype:number, calm?:boolean, seed?:number}} state
 * @param {number} t milliseconds since boot
 * @param {{x?:number,y?:number}} [out] optional scratch object to write into (the frame loop reuses
 *   one, because returning a fresh object per frame would allocate 60 of them a second)
 * @returns {{x:number,y:number}}
 */
export function shakeOffset(state, t, out = { x: 0, y: 0 }) {
  if (!state || state.calm) {
    out.x = 0;
    out.y = 0;
    return out;
  }

  /* ms -> s once, so the frequencies below can be written as Hz like a human would. */
  const s = (t || 0) * 0.001;
  const hype = clamp(state.hype || 0, 0, 1);

  /* Amplitude scales with the square of hype: a single tap should barely move the camera, and the
   * shake should feel like it *builds* rather than arriving all at once on the first input. */
  const amp = SHAKE_AMP * hype * hype;
  const seed = (state.seed | 0) || 0;
  const step = Math.floor(s * 120); /* 120Hz jitter grid: smooth enough to read as motion */

  out.x = amp * (noise1(step, seed) + 0.5 * noise1(step * 2, seed + 7));
  out.y = amp * (noise1(step + 1, seed + 13) + 0.5 * noise1(step * 2 + 1, seed + 19));
  return out;
}

/**
 * Starfield stretch, 0..1, monotonic non-decreasing in hype. Called by the warp shader as a
 * uniform; the "never unbounded at hype 1" half of the acceptance check is this function's ceiling.
 */
export function warpStretch(hype) {
  const h = clamp(hype || 0, 0, 1);
  return WARP_MIN + (WARP_MAX - WARP_MIN) * h;
}

/**
 * FOV punch on a big combo. Returns a multiplier on the base FOV (1 = no punch).
 *
 * `sinceMs` is how long ago the combo landed, in ms; it decays exponentially, so the caller owns the
 * event time and this stays a pure function. Zero in calm mode: a FOV punch is the most vestibular
 * thing in the show.
 */
export function zoomPulse(state, sinceMs) {
  if (!state || state.calm) return 1;
  const decay = Math.exp(-clamp(sinceMs || 0, 0, 5000) / 140);
  return 1 + ZOOM_MAX * decay;
}

/**
 * Ambient starfield positions, generated **once** at boot into caller-supplied typed arrays.
 *
 * Prefers an injected rng stream (`rng.fork('stars')` per #4's contract) so a replay draws the same
 * sky; without one it falls back to a fixed internal LCG. The fallback is a real stream rather than
 * a constant, because "every star at the same coordinate" is what a `() => 0.5` default would give
 * and that is a sky made of one point. Re-filling the same arrays is what keeps this off the frame
 * loop's allocation budget entirely.
 */
export function fillStars(arrays, rng, count) {
  const n = Math.min(count, arrays.x.length);
  let fallback = 0x9e3779b9;
  const next = (rng && typeof rng.next === 'function') ? rng.next.bind(rng) : () => {
    fallback = (fallback * 1664525 + 1013904223) >>> 0;
    return fallback / 4294967296;
  };
  for (let i = 0; i < n; i++) {
    arrays.x[i] = next();
    arrays.y[i] = next();
    /* depth biased away from the camera: a few near stars read as fast, a wall of them reads as noise */
    arrays.z[i] = Math.pow(next(), 1.7);
    arrays.b[i] = 0.25 + 0.75 * Math.pow(next(), 2);
  }
  return n;
}

/** The star count the renderer asks for. Small: stars are points, and the budget is fill rate. */
export const STAR_COUNT = 700;
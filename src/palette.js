/**
 * MASH — palette.
 *
 * PURE by contract (AGENTS.md): no DOM, no clock. Colours are HSL because the whole point is that
 * a palette is a handful of numbers the effect model can drift and interpolate cheaply, with no
 * lookup tables and no colour-picking UI.
 *
 * Curated rather than random-generated: DESIGN.md wants "loud, saturated, high-contrast" for a
 * 2-year-old on a tablet in daylight, which means S high, L mid-to-high, and neighbouring hues far
 * enough apart that a burst reads as a distinct colour and not as mush. The constraints those
 * choices imply are asserted in tools/model.test.mjs so a later "make it prettier" edit cannot
 * quietly walk a palette into muddy mid-greys.
 */

/**
 * Nine harmonies. Each stop is {h,s,l} with h in [0,360), s/l in [0,100].
 * `stops` are ordered so that interpolating between neighbours is always a legible transition.
 */
export const PALETTES = Object.freeze([
  { id: 'candy', name: 'Candy Floss', stops: [{ h: 330, s: 95, l: 68 }, { h: 20, s: 100, l: 66 }, { h: 48, s: 100, l: 62 }, { h: 190, s: 92, l: 60 }, { h: 275, s: 88, l: 68 }] },
  { id: 'jungle', name: 'Jungle Pop', stops: [{ h: 96, s: 88, l: 56 }, { h: 150, s: 82, l: 52 }, { h: 42, s: 100, l: 60 }, { h: 12, s: 96, l: 62 }, { h: 300, s: 78, l: 64 }] },
  { id: 'sunset', name: 'Sunset Chorus', stops: [{ h: 8, s: 100, l: 64 }, { h: 32, s: 100, l: 64 }, { h: 55, s: 100, l: 66 }, { h: 320, s: 90, l: 66 }, { h: 265, s: 84, l: 64 }] },
  { id: 'ocean', name: 'Ocean Splash', stops: [{ h: 186, s: 94, l: 58 }, { h: 214, s: 92, l: 62 }, { h: 258, s: 86, l: 66 }, { h: 168, s: 88, l: 54 }, { h: 44, s: 100, l: 64 }] },
  { id: 'bubblegum', name: 'Bubblegum', stops: [{ h: 345, s: 96, l: 70 }, { h: 200, s: 94, l: 64 }, { h: 268, s: 88, l: 70 }, { h: 130, s: 84, l: 60 }, { h: 52, s: 100, l: 66 }] },
  { id: 'citrus', name: 'Citrus Zest', stops: [{ h: 58, s: 100, l: 60 }, { h: 88, s: 92, l: 56 }, { h: 24, s: 100, l: 62 }, { h: 340, s: 94, l: 66 }, { h: 202, s: 92, l: 60 }] },
  { id: 'grape', name: 'Grape Soda', stops: [{ h: 282, s: 88, l: 62 }, { h: 312, s: 90, l: 64 }, { h: 232, s: 90, l: 62 }, { h: 176, s: 86, l: 56 }, { h: 40, s: 100, l: 64 }] },
  { id: 'rainbow', name: 'Full Rainbow', stops: [{ h: 0, s: 96, l: 62 }, { h: 62, s: 100, l: 60 }, { h: 128, s: 86, l: 54 }, { h: 196, s: 94, l: 58 }, { h: 262, s: 88, l: 64 }, { h: 322, s: 94, l: 66 }] },
  { id: 'sorbet', name: 'Sorbet', stops: [{ h: 14, s: 98, l: 70 }, { h: 46, s: 100, l: 68 }, { h: 172, s: 88, l: 58 }, { h: 226, s: 90, l: 66 }, { h: 292, s: 86, l: 70 }] },
].map((p) => Object.freeze({ ...p, stops: Object.freeze(p.stops.map((s) => Object.freeze(s))) })));

/** Wrap any angle into [0,360). Hue drift crosses 0 constantly, so this is load-bearing, not a nicety. */
export function wrapHue(h) {
  return ((h % 360) + 360) % 360;
}

/** Pick a palette at random for the session. */
export function pickPalette(rng) {
  return rng.pick(PALETTES);
}

/**
 * Hard swap to a *different* palette, for big events. Deterministic under rng, and never returns the
 * palette it was given (a swap you cannot see is not a swap).
 */
export function swap(rng, current) {
  const others = PALETTES.filter((p) => p !== current);
  return rng.pick(others.length > 0 ? others : PALETTES);
}

/**
 * Colour at a position along a palette, `t` in milliseconds, optionally hue-shifted (the slow drift)
 * and optionally written into `out` to avoid allocating per particle.
 *
 * Interpolates the shortest way round the hue circle, so drifting from 350 to 10 goes through 0
 * rather than backwards through the whole spectrum.
 */
export function colorAt(palette, t, hueShift = 0, out = {}) {
  const stops = palette.stops;
  const n = stops.length;
  const pos = (((t / 1000) * 0.25) % 1) * n;
  const i = Math.floor(pos) % n;
  const j = (i + 1) % n;
  const f = pos - Math.floor(pos);
  const a = stops[i];
  const b = stops[j];
  /* Shortest arc: never interpolate the long way round the wheel. */
  let dh = wrapHue(b.h - a.h + 180) - 180;
  out.h = wrapHue(a.h + dh * f + hueShift);
  out.s = a.s + (b.s - a.s) * f;
  out.l = a.l + (b.l - a.l) * f;
  return out;
}

/**
 * HSL -> linear-ish RGB in [0,1], written into `out` ({r,g,b}) to stay allocation-free in the
 * frame loop. The renderer wants RGB for its instanced attributes; the model wants HSL to drift.
 */
export function hslToRgb(h, s, l, out = {}) {
  const S = s / 100;
  const L = l / 100;
  const c = (1 - Math.abs(2 * L - 1)) * S;
  const hp = wrapHue(h) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = L - c / 2;
  out.r = r + m;
  out.g = g + m;
  out.b = b + m;
  return out;
}
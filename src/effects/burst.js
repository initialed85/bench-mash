/**
 * MASH — burst effect shape.
 *
 * DESIGN.md: radial additive sprites, 40-200 of them, hue from the live palette, random drag and
 * gravity so bursts never look mechanical. PURE: writes into a caller-supplied `out`, allocates
 * nothing, and takes rng/time from the caller.
 */
import { TUNING } from '../state.js';

/** DESIGN.md's stated range for a burst. */
export const BURST_MIN = 40;
export const BURST_MAX = 200;

/**
 * Fill `out` with the spawn parameters for a burst. `quality` scales the count down on weak frames
 * (state.quality is written by the renderer, read here — the model never measures frame time).
 */
export function shape(state, rng, event, out = {}) {
  const base = BURST_MIN + rng.next() * (BURST_MAX - BURST_MIN);
  /* Hype and quality both scale the count; calm mode trims it further (DESIGN.md "Safety"). */
  const scale = (0.6 + state.hype * 0.4) * (state.quality ?? 1) * (state.calm ? 0.4 : 1);
  out.count = Math.max(1, Math.round(base * scale));
  out.kind = 'burst';
  out.speed = rng.range(0.15, 0.55);
  out.drag = rng.range(0.85, 0.97);
  out.gravity = rng.range(-0.05, 0.12);
  out.curl = rng.range(-1.2, 1.2);
  out.life = rng.range(500, 1100);
  out.size = rng.range(0.012, 0.05);
  return out;
}

/** Per-particle randomisation applied at spawn time. */
export function emit(out, particle, rng, angle) {
  particle.vx = Math.cos(angle) * out.speed;
  particle.vy = Math.sin(angle) * out.speed;
  particle.spin = rng.range(-2, 2);
  return particle;
}

export const EFFECT = { kind: 'burst', shape, emit, maxPerEvent: BURST_MAX };
export default EFFECT;

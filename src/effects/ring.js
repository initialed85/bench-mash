/**
 * MASH — ring effect shape.
 *
 * DESIGN.md: an expanding ring that fades, optionally a chromatic double. Pure geometry: particles
 * are placed on a circle with outward velocity, and the model's integration step expands it.
 */
import { TUNING } from '../state.js';

export function shape(state, rng, event, out = {}) {
  out.kind = 'ring';
  /* A ring is cheap and legible even when quality drops, so it scales less than a burst. */
  const count = state.calm ? 24 : 48 + Math.round(rng.next() * 48);
  out.count = Math.max(1, Math.round(count * (0.7 + state.hype * 0.3) * (state.quality ?? 1)));
  out.speed = rng.range(0.25, 0.6);
  out.drag = 0.99;
  out.gravity = 0;
  out.curl = 0;
  out.life = rng.range(600, 900);
  out.size = rng.range(0.01, 0.03);
  out.chromatic = !state.calm && rng.chance(0.35);
  return out;
}

/** Place a particle on the circle. */
export function emit(out, particle, rng, angle) {
  particle.vx = Math.cos(angle) * out.speed;
  particle.vy = Math.sin(angle) * out.speed;
  particle.spin = 0;
  return particle;
}

export const EFFECT = { kind: 'ring', shape, emit, maxPerEvent: 96 };
export default EFFECT;

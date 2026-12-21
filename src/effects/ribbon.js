/**
 * MASH — ribbon effect shape.
 *
 * DESIGN.md: trail quads from drag input, fading over ~400ms. Driven by pointer drag rather than a
 * tap, so it emits along the segment the pointer travelled.
 */
export const RIBBON_LIFE_MS = 400;

export function shape(state, rng, event, out = {}) {
  out.kind = 'ribbon';
  out.count = state.calm ? 2 : 3 + Math.round(rng.next() * 5);
  out.life = RIBBON_LIFE_MS;
  out.speed = rng.range(0.02, 0.08);
  out.drag = 0.9;
  out.gravity = 0;
  out.curl = rng.range(-0.3, 0.3);
  out.size = rng.range(0.008, 0.02);
  return out;
}

export function emit(out, particle, rng, angle) {
  particle.vx = Math.cos(angle) * out.speed;
  particle.vy = Math.sin(angle) * out.speed;
  particle.spin = 0;
  return particle;
}

export const EFFECT = { kind: 'ribbon', shape, emit, maxPerEvent: 8 };
export default EFFECT;

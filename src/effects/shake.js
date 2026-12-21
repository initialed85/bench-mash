/**
 * MASH — shake (camera jitter).
 *
 * DESIGN.md: jitter scaled by hype, OFF in calm mode. It is not a particle effect — it produces no
 * sprites, only a camera offset the renderer reads from state, so shape() returns count 0.
 */
export function shape(state, rng, event, out = {}) {
  out.kind = 'shake';
  out.count = 0; /* no particles */
  out.life = 120 + Math.round(rng.next() * 180);
  /* Calm mode means no shake at all, not less shake. */
  out.amplitude = state.calm ? 0 : (0.004 + state.hype * 0.02);
  out.speed = 0;
  out.drag = 1;
  out.gravity = 0;
  out.curl = 0;
  out.size = 0;
  return out;
}

export const EFFECT = { kind: 'shake', shape, emit: null, maxPerEvent: 1 };
export default EFFECT;

/**
 * MASH — warp (starfield stretch, the "going fast" feeling).
 *
 * DESIGN.md: proportional to hype. Also particle-free — it drives a renderer-side stretch factor
 * the model publishes on state so the renderer stays a thin consumer.
 */
export function shape(state, rng, event, out = {}) {
  out.kind = 'warp';
  out.count = 0; /* no particles */
  out.life = 300 + Math.round(rng.next() * 500);
  /* Calm mode reduces the stretch rather than removing the effect entirely. */
  out.intensity = state.calm ? 0.2 : 0.3 + state.hype * 0.7;
  out.speed = 0;
  out.drag = 1;
  out.gravity = 0;
  out.curl = 0;
  out.size = 0;
  return out;
}

export const EFFECT = { kind: 'warp', shape, emit: null, maxPerEvent: 1 };
export default EFFECT;

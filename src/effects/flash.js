/**
 * MASH — flash effect shape.
 *
 * The shape is trivial; the *governor* is the safety-critical part and lives in governor.js. This
 * module never decides whether a flash happens — model.update() asks the governor first and only
 * calls in here if it said yes, so there is exactly one enforcement point (#9's test looks there).
 *
 * DESIGN.md: 60-120ms, luminance-capped.
 */
const MIN_MS = 60;
const MAX_MS = 120;

export function shape(state, rng, event, out = {}) {
  out.kind = 'flash';
  /* One flash per event, never a burst: a flash is a full-screen additive quad, not particles. */
  out.count = 1;
  out.life = MIN_MS + rng.next() * (MAX_MS - MIN_MS);
  out.size = 1;
  out.speed = 0;
  out.drag = 1;
  out.gravity = 0;
  out.curl = 0;
  return out;
}

export const EFFECT = { kind: 'flash', shape, emit: null, maxPerEvent: 1 };
export default EFFECT;

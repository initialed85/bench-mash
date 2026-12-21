/**
 * MASH — session state.
 *
 * PURE by contract: no WebGL, no DOM, no audio, no timers in this file (AGENTS.md). It is the
 * single place the show's mutable session values live, so the effect model, the renderer and the
 * tests all read and write the same object instead of each keeping their own copy.
 *
 * This is the scaffold: the fields below are the shape DESIGN.md "Architecture" promises, at
 * neutral defaults, with no behaviour attached. Tickets 4 (effect model + input router) and 5
 * (renderer + adaptive quality) fill them in — do not grow logic here that belongs to them.
 */

/** Neutral session state. `createState()` returns a fresh object so tests never share one. */
export function createState(overrides = {}) {
  return {
    /* the seed for this show; deterministic replay via ?seed= / #seed (ticket 4) */
    seed: 0,

    /* 0..1 hype meter: rises per input, decays when idle; drives everything visual */
    hype: 0,
    combo: 0,

    /* curated palette / emoji pack indices, chosen per session (tickets 5, 6) */
    palette: 0,
    pack: 0,

    /* calm mode: no shake, no hard flashes, reduced particle counts (ticket 9) */
    calm: false,

    /* 0..1 adaptive quality scalar, measured from frame time — never from device model (ticket 5) */
    quality: 1,

    ...overrides,
  };
}

/** The live session state for this page load. */
export const state = createState();

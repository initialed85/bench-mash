/**
 * MASH — flash governor.
 *
 * PHOTOSENSITIVITY, NON-NEGOTIABLE (AGENTS.md, DESIGN.md "Safety"). A fullscreen flash is the one
 * effect that can hurt a viewer, so this is the one module whose job is to say *no*. It is pure and
 * takes its clock from the caller: no Date.now(), no timers, so the cap can be tested exactly
 * rather than hoped for.
 *
 * TWO independent constraints, both enforced:
 *
 *   1. a sliding-window count cap — at most MAX_FLASHES_PER_S in any FLASH_WINDOW_MS;
 *   2. a minimum gap between two granted flashes.
 *
 * The count cap alone is NOT sufficient and this is the part worth understanding: three flashes at
 * t=0, 10ms, 20ms satisfy "3 per second" perfectly while being about the most photosensitive
 * pattern that exists. The gap is what makes a burst safe, and because 340ms x 2 = 680ms leaves no
 * room for a fourth in any 1000ms window, the gap arithmetically subsumes the count cap. Both are
 * implemented and both are asserted, so neither can be quietly deleted later.
 *
 * DESIGN.md also asks that we never alternate high-contrast red/blue above 3Hz. The two constraints
 * above subsume that: any two flashes are >=340ms apart, so no red/blue pair can exceed ~2.9Hz.
 * Ticket 9 asserts the subsumption rather than adding parallel logic.
 */

import { TUNING } from '../state.js';

/**
 * Create a governor. `t` is always supplied in **milliseconds** by the caller.
 *
 * @param {object} [opts] overrides, for tests that want a deliberately different window
 */
export function createFlashGovernor(opts = {}) {
  const windowMs = opts.windowMs ?? TUNING.FLASH_WINDOW_MS;
  const maxPerWindow = opts.maxPerWindow ?? TUNING.MAX_FLASHES_PER_S;
  const minGapMs = opts.minGapMs ?? TUNING.MIN_FLASH_GAP_MS;
  const lumaCap = opts.lumaCap ?? TUNING.FLASH_LUMA_CAP;

  /** Granted flash times, oldest first, pruned to the window. */
  const grants = [];

  const governor = {
    /**
     * May a flash happen at `t`?
     *
     * @param {number} t ms
     * @param {object} [state] session state; in calm mode the answer is always false
     * @returns {boolean}
     */
    allow(t, state) {
      /* Calm mode grants nothing at all — a real mode, not a lower rate. */
      if (state && state.calm) return false;

      /* Prune everything outside the sliding window (grants are appended in order, so a prefix is safe). */
      while (grants.length > 0 && t - grants[0] >= windowMs) grants.shift();

      /* Constraint 1: count cap. */
      if (grants.length >= maxPerWindow) return false;

      /* Constraint 2: minimum gap since the last grant. */
      const last = grants[grants.length - 1];
      if (last !== undefined && t - last < minGapMs) return false;

      grants.push(t);
      return true;
    },

    /** Clamp an alpha/luminance to the safe ceiling, whatever the effect asked for. */
    clampLuma(alpha) {
      return Math.min(alpha, lumaCap);
    },

    /** Number of flashes currently inside the window (for tests and the parent panel). */
    get count() {
      return grants.length;
    },

    /** Drop all history — used when the show restarts. */
    reset() {
      grants.length = 0;
    },
  };

  return governor;
}
/**
 * MASH — effect chooser.
 *
 * PURE: no clock, no hidden state beyond a short recency list. Given the same hype and the same rng
 * it produces the same sequence, which is what makes a replay identical and what lets the tests
 * assert the distribution instead of eyeballing it.
 *
 * Two behaviours DESIGN.md asks for:
 *   - recently-used effects are penalised, so the show varies instead of machine-gunning one kind;
 *   - at high hype, spectacle-ish kinds gain weight, so mashing escalates visibly.
 */

/** Kinds that read as a bigger event and should bias in as hype rises. */
export const SPECTACLE_KINDS = Object.freeze(['ring', 'flash', 'ribbon', 'warp', 'zoomPulse']);

/** How many recent picks stay penalised, and by how much (the most recent is hit hardest). */
const RECENT_WINDOW = 4;
const RECENT_PENALTY = 0.25;

/**
 * @param {string[]} kinds eligible effect kinds
 * @param {object} rng seeded RNG
 */
export function createChooser(kinds, rng) {
  if (!Array.isArray(kinds) || kinds.length === 0) throw new Error('createChooser needs kinds');
  const eligible = [...kinds];
  /** Most recent first. */
  const recent = [];

  return {
    kinds: eligible,

    /**
     * Pick a kind. `hype` is 0..1; `recentOverride` lets a caller (or a test) pin the recency list.
     * @returns {string}
     */
    next(hype = 0) {
      if (eligible.length === 0) return null;

      /* Only the IMMEDIATELY preceding kind is hard-excluded — that is the "never twice in a row"
       * guarantee. Zeroing the whole recent list would be wrong in two ways: it over-penalises
       * kinds that were merely recent, and when eligible.length <= RECENT_WINDOW it can zero every
       * candidate at once, after which the weighted pick degenerates to always returning index 0. */
      const excluded = eligible.length >= 3 ? recent[0] : null;

      /* Weights: recency penalty decays with age; spectacle kinds gain with hype. */
      let total = 0;
      const weights = eligible.map((kind) => {
        let w = 1;

        if (kind === excluded) {
          w = 0;
        } else {
          /* Recency: the newest pick is multiplied by RECENT_PENALTY, decaying over RECENT_WINDOW. */
          const age = recent.indexOf(kind);
          if (age >= 0 && age < RECENT_WINDOW) {
            const decay = 1 - age / RECENT_WINDOW; /* 1 -> newest, approaching 0 -> oldest */
            w *= 1 - (1 - RECENT_PENALTY) * decay;
          }

          /* Hype: spectacle kinds gain up to a 3x bias at full hype. */
          if (SPECTACLE_KINDS.includes(kind)) w *= 1 + hype * 2;
        }

        total += w;
        return w;
      });

      /* Weighted pick over the non-excluded candidates. */
      let r = rng.next() * total;
      for (let i = 0; i < eligible.length; i++) {
        if (weights[i] <= 0) continue;
        r -= weights[i];
        if (r <= 0) {
          const kind = eligible[i];
          recent.unshift(kind);
          if (recent.length > RECENT_WINDOW) recent.pop();
          return kind;
        }
      }

      /* Floating point fallback: last candidate with non-zero weight. */
      const positive = eligible.filter((k, i) => weights[i] > 0);
      const fallback = positive.length > 0 ? positive[positive.length - 1] : eligible[0];
      recent.unshift(fallback);
      if (recent.length > RECENT_WINDOW) recent.pop();
      return fallback;
    },

    /** Recent picks, newest first (read-only view for tests/diagnostics). */
    get recentUsed() {
      return [...recent];
    },
  };
}
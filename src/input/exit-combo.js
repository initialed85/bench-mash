/**
 * MASH — exit combo (M-A-S-H) and hold triggers.
 *
 * PURE by contract: no DOM, no clock, no audio. Time is injected as milliseconds, so the state
 * machine is exactly testable — which matters because a hold that fires on the wrong frame, or a
 * combo that resets one key early, is invisible until a toddler cannot get back to the start screen.
 *
 * The exit combo is deliberately forgiving: it is a 2-year-old's escape hatch, so it accepts a
 * mismatch by restarting rather than by locking out, and it is case-insensitive.
 */

import { TUNING } from '../state.js';

/**
 * The M-A-S-H state machine.
 *
 * Mismatch rule (worth stating because it is the one a reimplementation gets wrong): on a wrong key
 * the sequence resets to 0 and then RE-PROCESSES the incoming key. So `M B M A S H` opens the panel —
 * the stray B discards progress, and the M that follows starts a fresh sequence rather than being
 * swallowed by the reset.
 */
export function createExitCombo(opts = {}) {
  const sequence = opts.sequence ?? TUNING.EXIT_SEQUENCE;
  const gapMs = opts.gapMs ?? TUNING.EXIT_GAP_MS;
  const onOpen = opts.onOpen ?? (() => {});

  let progress = 0;
  let lastT = 0;

  const combo = {
    /** How many characters of the sequence are matched so far. */
    get progress() {
      return progress;
    },
    /** True while the sequence is partially matched (so the panel can show it). */
    get inFlight() {
      return progress > 0;
    },

    /**
     * Feed one key. `t` is ms.
     * @param {string} key a single character (already normalised to a single key name)
     * @returns {'progress'|'open'|'reset'|null}
     */
    feed(key, t) {
      if (typeof key !== 'string' || key.length === 0) return null;
      const ch = key.toLowerCase();

      /* Gap expiry is checked BEFORE matching: a slow typist starts over, not mid-word. */
      if (progress > 0 && t - lastT > gapMs) {
        progress = 0;
      }

      const expected = sequence[progress];
      if (ch === expected) {
        progress += 1;
        lastT = t;
        if (progress >= sequence.length) {
          progress = 0;
          onOpen(t);
          return 'open';
        }
        return 'progress';
      }

      /* Mismatch: reset, then re-process this key against the fresh sequence. */
      progress = 0;
      if (ch === sequence[0]) {
        progress = 1;
        lastT = t;
        return 'progress';
      }
      return 'reset';
    },

    /** Forgetting the sequence (e.g. the panel closed). */
    reset() {
      progress = 0;
    },
  };

  return combo;
}

/**
 * A press-and-hold trigger: Start on a gamepad, or a long press in a screen corner.
 *
 * Fires ONCE per hold — `update()` returns true on the frame the threshold is crossed and false
 * until the input is released again, so a held button cannot open the panel sixty times a second.
 */
export function createHoldTrigger(opts = {}) {
  const holdMs = opts.holdMs ?? TUNING.EXIT_HOLD_MS;
  let heldSince = null;
  let fired = false;

  return {
    /** Call every frame with the current hold state. `t` is ms. */
    update(t, held) {
      if (!held) {
        heldSince = null;
        fired = false;
        return false;
      }
      if (heldSince === null) {
        heldSince = t;
        fired = false;
      }
      if (!fired && t - heldSince >= holdMs) {
        fired = true;
        return true;
      }
      return false;
    },
    /** True once the threshold has been crossed and not yet released. */
    get fired() {
      return fired;
    },
    /** How long the hold has been running, or 0. */
    get heldFor() {
      return heldSince === null ? 0 : 0;
    },
    reset() {
      heldSince = null;
      fired = false;
    },
  };
}
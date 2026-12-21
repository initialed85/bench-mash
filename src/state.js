/**
 * MASH — session state.
 *
 * PURE by contract: no WebGL, no DOM, no audio, no timers in this file (AGENTS.md). It is the
 * single place the show's mutable session values live, so the effect model, the renderer and the
 * tests all read and write the same object instead of each keeping their own copy.
 *
 * TIME UNITS: every duration here is **milliseconds** — `dt` and `t` alike. DESIGN.md speaks in ms
 * throughout (60–120ms flashes, ~400ms ribbons, >33ms frame times) and the renderer measures in ms,
 * so a single unit removes the one conversion that is easy to get wrong at the boundary. A half-life
 * written in seconds next to ms constants elsewhere is a 1000x bug that looks like "the hype meter
 * is dead" rather than an error.
 *
 * This file has no dependencies at all, so it stays trivially testable with no globals installed.
 */

/**
 * Tuning constants, frozen for the session. DESIGN.md leaves several of these open; the values
 * chosen are recorded in ticket 4 and asserted by tools/model.test.mjs, so a later cosmetic edit
 * cannot silently change the feel or, worse, the flash governor.
 */
export const TUNING = Object.freeze({
  /* Hype: DESIGN open question, resolved at 2.5s half-life. */
  HYPE_HALF_LIFE_MS: 2500,
  HYPE_RISE: 0.12,
  COMBO_GAIN: 0.02,

  /* Combo resets after this long with no input. */
  COMBO_RESET_MS: 1000,

  /* A spectacle every Nth combo (DESIGN open question). */
  SPECTACLE_EVERY: 8,

  /*
   * Flash governor — PHOTOSENSITIVITY, NON-NEGOTIABLE (AGENTS.md).
   * Two independent constraints, both enforced: a sliding-window count cap AND a minimum gap.
   * The count cap alone permits three flashes inside 50ms, which satisfies "<=3 per second" while
   * being about the most photosensitive pattern there is; the gap is what makes the burst safe.
   * Do not loosen either to make something look better.
   */
  MAX_FLASHES_PER_S: 3,
  FLASH_WINDOW_MS: 1000,
  MIN_FLASH_GAP_MS: 340,
  FLASH_LUMA_CAP: 0.75,

  /* Global spawn budget, scaled by state.quality. */
  MAX_SPAWNS_PER_S: 300,
  PARTICLE_CAP: 8000,
  MIN_ACTIVE_PARTICLES: 1024,

  /* Emoji atlas cap (ticket 6 owns the atlas; the cap is shared so we have one number, not two). */
  EMOJI_CAP: 600,

  /* Exit combo (M-A-S-H). */
  EXIT_SEQUENCE: 'mash',
  EXIT_GAP_MS: 2000,
  EXIT_HOLD_MS: 1200,
});

/** Neutral session state. `createState()` returns a fresh object so tests never share one. */
export function createState(overrides = {}) {
  return {
    /* the seed for this show; deterministic replay via ?seed= / #seed (ticket 4) */
    seed: 0,

    /* the RNG for this session, injected by the caller (main.js) — this file declares no dependencies */
    rng: null,

    /* 0..1 hype meter: rises per input, decays when idle; drives everything visual */
    hype: 0,
    combo: 0,

    /* ms since the last input — combo expiry is measured from this, not from a wall clock */
    idleMs: 0,

    /* curated palette / emoji pack indices, chosen per session (tickets 5, 6) */
    palette: 0,
    pack: 0,

    /* calm mode: no shake, no hard flashes, reduced particle counts (ticket 9) */
    calm: false,

    /* 0..1 adaptive quality scalar, measured from frame time — never from device model (ticket 5) */
    quality: 1,

    /* audio mute (ticket 7 owns audio; the flag lives here so state stays one object) */
    muted: false,

    ...overrides,
  };
}

/** The live session state for this page load. */
export const state = createState();

/**
 * Register one input. `strength` is 0..1 (pointer pressure, key weight); combo grows per input and
 * the rise scales with it, so mashing rewards speed while hype stays bounded by the clamp.
 */
export function onInput(s, strength = 1) {
  s.combo += 1;
  s.idleMs = 0;
  const rise = TUNING.HYPE_RISE * strength * (1 + s.combo * TUNING.COMBO_GAIN);
  s.hype = Math.min(1, Math.max(0, s.hype + rise));
  return s.combo;
}

/**
 * Advance time: decay hype exponentially and expire the combo. `dt` is **milliseconds**, clamped so
 * a backgrounded tab or a long GC pause cannot make the meter vanish in one call — ticket 9 owns
 * pausing decay while hidden, rather than this guessing.
 */
export function update(s, dt) {
  /* Physics and decay use a CLAMPED step so one absurd dt (a restored tab, a long GC pause) cannot
   * erase the meter in a single call. */
  const step = Math.min(100, Math.max(0, dt));
  s.hype = Math.max(0, s.hype * 0.5 ** (step / TUNING.HYPE_HALF_LIFE_MS));

  /* The combo clock uses the TRUE dt, not the clamped one. Clamping it would make the combo timer
   * silently slow down whenever frames run long: a 999ms hitch would only count as 100ms, so a
   * 2-year-old who stops mashing for a real second would keep their combo. "Combo resets after 1s of
   * no input" must mean 1s of wall time regardless of how the frames happened to land. */
  s.idleMs += Math.max(0, dt);
  if (s.idleMs >= TUNING.COMBO_RESET_MS) s.combo = 0;
  return s;
}

/** Back to a neutral session, keeping the seed so a replay can start over. */
export function reset(s) {
  const seed = s.seed;
  return Object.assign(s, createState({ seed, rng: s.rng }));
}
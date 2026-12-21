/**
 * MASH — adaptive quality.
 *
 * PURE by contract (AGENTS.md): no WebGL, no DOM, no timers. `devicePixelRatio` and frame times are
 * injected, so `node --test tools/render.test.mjs` drives the real policy with synthetic frame-time
 * series instead of guessing at a GPU's mood.
 *
 * DESIGN.md "Performance budget": "Adaptive quality is a first-class module: it measures frame time
 * (EMA), moves a single `quality`-scalar (0..1) and everything else reads that scalar for particle
 * counts, glow, shake and emoji budget. Never branch on device model — branch on measured
 * performance." That scalar is the only output that leaves this module other than the DPR clamp;
 * #4 turns `state.quality` into `liveCap` and owns the particle budget formula, so nothing here
 * recomputes a spawn count.
 *
 * Two independent controllers, both deliberately dumb and hysteretic:
 *
 *   1. the quality scalar — a continuous map from frame-time EMA to [0,1], rate-limited so quality
 *      does not visibly pop. It falls faster than it recovers, because the cost of dropping a
 *      particle early is invisible and the cost of dropping one late is a stutter in front of a
 *      toddler.
 *   2. the DPR clamp — a two-state latch (full vs. reduced) with dwell timers on both edges. Pixel
 *      count is the most expensive lever we have and the most visible when it moves, so it gets a
 *      longer recovery window than the drop window.
 *
 * Frame ordering matters and is owned by the caller (src/main.js): sample frame time *before* the
 * effect model's update, so the model's `liveCap` reflects this frame's measurement rather than
 * last frame's. Sampling after would leave a one-frame lag that #9's perf assertions would read as
 * flakiness rather than as wiring.
 */

/** DESIGN.md "Performance budget", verbatim where it states a number. */
export const QUALITY_TUNING = {
  /* Frame-rate target and the point we consider the show broken. 16.7ms is 60fps; 30ms is well
   * under the ≥45fps floor DESIGN insists on, so at that point we are already past saving it. */
  goodMs: 16.7,
  badMs: 30,

  /* EMA time constant. Short enough to notice a genuinely bad frame, long enough that a single
   * 40ms GC pause or a compositor hiccup does not read as a sustained slowdown. */
  emaTauS: 0.45,

  /* Quality ramp rates, in scalar units per second. Asymmetric on purpose. */
  fallPerS: 1.4,
  risePerS: 0.35,

  /* DPR latch: min(devicePixelRatio, MAX_DPR) normally, LOW_DPR when the EMA says we are losing.
   * The two dwell windows differ — drop fast, recover slowly — which is what stops the clamp from
   * oscillating around the threshold on a device that sits near it. */
  maxDpr: 2,
  lowDpr: 1.25,
  dprDropAboveMs: 22,   /* DESIGN: "drop to 1.25 when frame time >22ms sustained" */
  dprRecoverBelowMs: 19, /* hysteresis gap below the drop point */
  dprDropAfterMs: 700,
  dprRecoverAfterMs: 4000,
};

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * @param {object} [opts]
 * @param {number} [opts.devicePixelRatio] injected, never read from `window`
 * @param {object} [opts.tuning] partial override of QUALITY_TUNING (tests use this)
 * @param {object} [opts.state] optional; when given, `sample()` writes `state.quality`
 */
export function createQuality(opts = {}) {
  const t = { ...QUALITY_TUNING, ...(opts.tuning || {}) };
  const devicePixelRatio = opts.devicePixelRatio ?? 1;
  const state = opts.state || null;

  /** Full-resolution target for this device. Never exceeds DESIGN's clamp of 2. */
  const dprFull = clamp(devicePixelRatio || 1, 0.5, t.maxDpr);
  const dprLow = Math.min(t.lowDpr, dprFull);

  const out = { quality: 1, dpr: dprFull, emaMs: t.goodMs };

  let quality = 1;
  let dprLowLatched = false;
  let aboveMs = 0;   /* how long the EMA has been over the drop point */
  let belowMs = 0;   /* how long the EMA has been under the recover point */
  let frames = 0;
  let dprTransitions = 0;

  /** EMA of frame time in ms. `Math.exp` once per frame is nothing next to a draw call. */
  function stepEma(dtMs) {
    const dtS = clamp(dtMs, 0, 250) / 1000;
    const alpha = 1 - Math.exp(-dtS / t.emaTauS);
    out.emaMs += (clamp(dtMs, 0, 250) - out.emaMs) * alpha;
  }

  /** Continuous quality target from the EMA: 1 at `goodMs`, 0 at `badMs`, linear between. */
  function targetQuality(emaMs) {
    if (emaMs <= t.goodMs) return 1;
    if (emaMs >= t.badMs) return 0;
    return 1 - (emaMs - t.goodMs) / (t.badMs - t.goodMs);
  }

  function stepDprLatch(dtMs) {
    const ema = out.emaMs;
    if (ema > t.dprDropAboveMs) {
      aboveMs += dtMs;
      belowMs = 0;
    } else if (ema < t.dprRecoverBelowMs) {
      belowMs += dtMs;
      aboveMs = 0;
    } else {
      /* inside the hysteresis gap: hold whatever we decided, and let both counters decay so a
       * long stretch of "fine but not great" cannot accumulate into a transition. */
      aboveMs = Math.max(0, aboveMs - dtMs);
      belowMs = Math.max(0, belowMs - dtMs);
    }

    if (!dprLowLatched && aboveMs >= t.dprDropAfterMs) {
      dprLowLatched = true;
      dprTransitions++;
    } else if (dprLowLatched && belowMs >= t.dprRecoverAfterMs) {
      dprLowLatched = false;
      dprTransitions++;
    }
    out.dpr = dprLowLatched ? dprLow : dprFull;
  }

  return {
    tuning: t,

    /**
     * Fold one frame in. Mutates and returns `out`, whose identity never changes: a fresh object
     * per frame would put 60 allocations a second in the frame loop, and DESIGN's budget says zero.
     * Callers read `.quality` / `.dpr` off the return value or off the getters below.
     */
    sample(dtMs) {
      const dt = clamp(dtMs, 0, 250);
      frames++;
      stepEma(dt);
      stepDprLatch(dt);

      /* rate-limit toward the target rather than snapping to it */
      const target = targetQuality(out.emaMs);
      const rate = target < quality ? t.fallPerS : t.risePerS;
      const maxStep = rate * (dt / 1000);
      quality += clamp(target - quality, -maxStep, maxStep);
      quality = clamp(quality, 0, 1);

      out.quality = quality;
      if (state) state.quality = quality;
      return out;
    },

    /** Read-only view for the debug surface and for #9's assertions. */
    stats() {
      return {
        quality,
        emaMs: out.emaMs,
        dpr: out.dpr,
        dprFull,
        dprLow,
        latchedLow: dprLowLatched,
        dprTransitions,
        frames,
      };
    },

    get quality() { return quality; },
    get dpr() { return out.dpr; },
    get emaMs() { return out.emaMs; },
    get latchedLow() { return dprLowLatched; },
  };
}
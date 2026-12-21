/**
 * MASH — the emoji pop effect (ticket 6). PURE by contract (AGENTS.md).
 *
 * What this file is: the pooled sprite store for emoji sprites, plus the spawn/integration maths
 * that decides where each one goes, how big, how fast it spins and how long it lives. It owns no
 * pixels and knows nothing about WebGL — `src/render/emoji-atlas.js` turns a glyph index into UVs,
 * and the renderer (#5) draws one instanced mesh from these arrays.
 *
 * Three contracts this file is written against, all of them from ticket 4's frozen spec:
 *
 *  - **Zero allocation after warmup.** Every field lives in a preallocated typed array sized to
 *    `EMOJI_CAP`, created once. `spawn()` writes into a slot and returns an integer; it never builds
 *    an object, and `update()` swaps the dead slot with the last live one instead of filtering an
 *    array. A frame loop that allocates is a frame loop that stutters on the GC.
 *  - **Dense live range.** Live sprites always occupy `[0, liveCount)`, so the renderer can copy a
 *    contiguous slice straight into instanced attributes with no compaction pass and no holes.
 *  - **The cap is a ceiling, not a target.** `liveCount` can never exceed `EMOJI_CAP`; spawning into
 *    a full pool is refused rather than growing the pool or evicting anything. A saturated screen
 *    gains nothing from a 601st sprite, and the fade frees slots on its own.
 *
 * Motion is integrated *here* (pure, `dt` injected, no clock reads) rather than in the renderer —
 * the same principle ticket 4 applies to the general particle pool: physics belongs where
 * `node --test` can drive it, and the GPU path stays a thin read.
 *
 * Boundary with ticket 4: they own the generic particle pool and the global spawn budget, and they
 * register *kinds* into their `HANDLERS` table. Emoji is their `emoji` kind; `registerEmojiEffects()`
 * below is the one-line adapter that plugs this into that table. It takes the registrar as an
 * argument instead of importing it, because `src/effects/model.js` is theirs to write and this file
 * must load — and be testable — before it exists.
 */

/** Hard ceiling on live emoji sprites (DESIGN.md, and ticket 4's frozen `EMOJI_CAP`). One number. */
export const EMOJI_CAP = 600;

/** DESIGN.md: "random scale 0.3×–3×". */
export const EMOJI_SCALE_MIN = 0.3;
export const EMOJI_SCALE_MAX = 3;

/** Seconds a sprite lives for, before the rng jitters it. */
export const EMOJI_LIFE_S = 1.6;
/** Per-sprite life jitter: `life = EMOJI_LIFE_S * (1 ± EMOJI_LIFE_JITTER)`. */
export const EMOJI_LIFE_JITTER = 0.4;

/** Launch speed in normalised-screen units per second. */
export const EMOJI_SPEED_MIN = 0.12;
export const EMOJI_SPEED_MAX = 0.55;

/** Spin in radians/second; sign is random, so half the sprites counter-rotate. */
export const EMOJI_SPIN_MAX = 6;

/** Downward pull applied to velocity, so pops arc instead of drifting forever in a straight line. */
export const EMOJI_GRAVITY = 0.22;

/**
 * Spawn parameters for one sprite. All randomness is drawn from the injected rng; nothing here
 * reads a clock or `Math.random`, so a seeded session replays exactly.
 */
export function createEmojiLayer(opts = {}) {
  const rng = opts.rng;
  if (!rng || typeof rng.next !== 'function') {
    throw new TypeError('createEmojiLayer needs an rng exposing next() — inject one (src/rng.js, ticket 4)');
  }
  /* The atlas is optional so the pure maths can be tested without building any canvas, and so the
   * layer still works if boot has not produced one yet. Without it, glyph indices are 0. */
  const atlas = opts.atlas || null;
  const cap = Number.isInteger(opts.cap) && opts.cap > 0 ? opts.cap : EMOJI_CAP;

  /* Preallocated once, at construction — the whole point of the SoA layout. `glyph` is a Uint16
   * because it indexes atlas cells (a few hundred at most), and the renderer needs it per instance. */
  const x = new Float32Array(cap);
  const y = new Float32Array(cap);
  const vx = new Float32Array(cap);
  const vy = new Float32Array(cap);
  const scale = new Float32Array(cap);
  const rot = new Float32Array(cap);
  const spin = new Float32Array(cap);
  const life = new Float32Array(cap);
  const maxLife = new Float32Array(cap);
  const glyph = new Uint16Array(cap);

  let liveCount = 0;
  let spawnedTotal = 0;
  let refusedTotal = 0;
  /** Which pack is on screen right now; `swapPack()` changes it mid-show on big events. */
  let packIndex = Number.isInteger(opts.packIndex) ? opts.packIndex : 0;

  /** Range of atlas cell indices belonging to the active pack, resolved from the atlas once per swap. */
  let packOffset = 0;
  let packCount = 0;

  /**
   * Pick a glyph index from the active pack, skipping cells the atlas found blank (a platform can
   * have an emoji font with holes in it). Falls back to cell 0 when there is no atlas.
   */
  function pickGlyph() {
    if (!atlas || packCount === 0) return 0;
    const blank = atlas.blank;
    /* Try the pack's own cells first; only if *every* one of them is blank do we fall back to the
     * shape cells, which are guaranteed to have drawn something. */
    for (let tries = 0; tries < packCount; tries++) {
      const i = packOffset + ((rng.int(packCount) + tries) % packCount);
      if (!blank || !blank[i]) return i;
    }
    const shapeStart = atlas.shapeOffset;
    const shapeCount = atlas.shapeCount || 0;
    if (shapeCount > 0) return shapeStart + rng.int(shapeCount);
    return packOffset;
  }

  function resolvePackRange() {
    if (!atlas || typeof atlas.rangeForPack !== 'function') {
      packOffset = 0;
      packCount = 0;
      return;
    }
    const range = atlas.rangeForPack(packIndex);
    packOffset = range.offset;
    packCount = range.count;
  }
  resolvePackRange();

  /**
   * Spawn `count` sprites around a point. Coordinates are the router's normalised `[0,1]` space
   * (ticket 4's convention), not pixels.
   *
   * @returns {number} how many sprites were actually spawned — less than `count` once the cap bites.
   */
  function spawn(event = {}) {
    const cx = Number.isFinite(event.x) ? event.x : 0.5;
    const cy = Number.isFinite(event.y) ? event.y : 0.5;
    let count = Number.isInteger(event.count) ? event.count : 1;
    if (count < 0) count = 0;
    /* Never promise more than the pool can hold: the caller's `count` is a request, the cap is law. */
    if (liveCount + count > cap) count = Math.max(0, cap - liveCount);
    if (count === 0) {
      refusedTotal++;
      return 0;
    }

    for (let n = 0; n < count; n++) {
      const i = liveCount++;
      const angle = rng.next() * Math.PI * 2;
      /* Speed scales with size: a 3× emoji that flies like a 0.3× one reads as two different
       * effects, and big slow shapes are the ones that land with a toddler. */
      const size = EMOJI_SCALE_MIN + rng.next() * (EMOJI_SCALE_MAX - EMOJI_SCALE_MIN);
      const speed = (EMOJI_SPEED_MIN + rng.next() * (EMOJI_SPEED_MAX - EMOJI_SPEED_MIN)) / size;

      x[i] = cx;
      y[i] = cy;
      vx[i] = Math.cos(angle) * speed;
      vy[i] = Math.sin(angle) * speed;
      scale[i] = size;
      rot[i] = rng.next() * Math.PI * 2;
      spin[i] = (rng.next() * 2 - 1) * EMOJI_SPIN_MAX;
      const span = EMOJI_LIFE_S * (1 + (rng.next() * 2 - 1) * EMOJI_LIFE_JITTER);
      life[i] = span;
      maxLife[i] = span;
      glyph[i] = pickGlyph();
    }
    spawnedTotal += count;
    return count;
  }

  /**
   * Integrate motion and life. `dt` is injected — no clock is read here — and clamped so a long
   * tab-out cannot teleport every sprite off-screen in one step.
   */
  function update(dt) {
    const step = dt > 0.1 ? 0.1 : dt > 0 ? dt : 0;
    for (let i = 0; i < liveCount; i++) {
      life[i] -= step;
      if (life[i] <= 0) {
        /* Swap-remove: move the last live sprite into this slot and re-process it. Keeps the live
         * range dense without allocating or shifting the tail of the arrays. */
        const last = --liveCount;
        if (i !== last) {
          x[i] = x[last]; y[i] = y[last]; vx[i] = vx[last]; vy[i] = vy[last];
          scale[i] = scale[last]; rot[i] = rot[last]; spin[i] = spin[last];
          life[i] = life[last]; maxLife[i] = maxLife[last]; glyph[i] = glyph[last];
        }
        i--;
        continue;
      }
      vy[i] -= EMOJI_GRAVITY * step;
      x[i] += vx[i] * step;
      y[i] += vy[i] * step;
      rot[i] += spin[i] * step;
    }
    return liveCount;
  }

  /** 0..1 remaining life — the renderer's fade. 1 at birth, 0 at death. */
  function alphaAt(i) {
    if (i < 0 || i >= liveCount) return 0;
    const span = maxLife[i];
    if (span <= 0) return 0;
    const t = life[i] / span;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  }

  /** Switch packs mid-show. Re-resolves the atlas range; allocates nothing. */
  function swapPack(index) {
    packIndex = Number.isInteger(index) ? index : 0;
    resolvePackRange();
  }

  /** Drop every live sprite (used by the exit/reset path and by tests). */
  function clear() {
    liveCount = 0;
  }

  return {
    /* Read-only accessors. The renderer copies slices of these; it never writes them. */
    cap,
    get liveCount() { return liveCount; },
    get packIndex() { return packIndex; },
    get spawnedTotal() { return spawnedTotal; },
    get refusedTotal() { return refusedTotal; },
    x, y, vx, vy, scale, rot, spin, life, maxLife, glyph,

    spawn,
    update,
    alphaAt,
    swapPack,
    clear,

    /** Glyph index of sprite `i`, or -1 when out of range. */
    glyphAt(i) { return i >= 0 && i < liveCount ? glyph[i] : -1; },
  };
}

/**
 * The seam into ticket 4's effect table.
 *
 * `registerEffect` is `src/effects/model.js`'s `registerEffect(kind, fn)`; this takes it as a
 * parameter rather than importing it so that neither file has to wait for the other. Passing
 * anything falsy is a no-op, which makes the call safe at boot before the model exists.
 *
 * @returns {boolean} whether a handler was registered.
 */
export function registerEmojiEffects(registerEffect, layer, opts = {}) {
  if (typeof registerEffect !== 'function' || !layer) return false;
  const strength = Number.isFinite(opts.strength) ? opts.strength : 1;
  registerEffect('emoji', (event = {}) => {
    /* `strength` is the router's normalised input pressure (0..1+); it scales how many sprites one
     * tap throws, which is what makes mashing feel like escalation rather than a bigger single pop. */
    const count = Math.max(1, Math.round((opts.count || 3) * strength));
    return layer.spawn({ x: event.x, y: event.y, count });
  });
  return true;
}
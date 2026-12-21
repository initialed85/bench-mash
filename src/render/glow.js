/**
 * MASH — glow sprites ("fake bloom"), generated at runtime.
 *
 * DESIGN.md's rule is absolute: **no image files, no asset fetches**. Every texture this show uses
 * is drawn into a canvas at boot from a radial gradient. That keeps the repo free of binary assets
 * (a scaffold test enforces it), keeps first paint fast, and means the glow can be re-tinted per
 * palette without shipping five variants of the same blob.
 *
 * Two things are exported, deliberately:
 *
 *   - `GLOW_STOPS`, plain data. The gradient's shape — how many stops, at what offsets, with what
 *     alpha — is a *tuning decision*, and a testable one. Asserting on it needs no canvas and no DOM.
 *   - `makeGlowTexture()`, which paints those stops through an injected canvas factory. The factory
 *     is a parameter rather than a `document.createElement` call so `node --test` can hand in the
 *     recording context from `tools/stub.mjs` and assert the gradient really was built, and so the
 *     browser path stays the only place that knows what a DOM canvas is.
 *
 * "Fake bloom" is the honest name for the technique: we are not post-processing anything. Particles
 * are additive quads whose fragment is this sprite, so overlapping particles brighten each other and
 * the whole scene looks like it is emitting light. One draw call, no framebuffer copies, and it
 * costs nothing on the tablets this has to run at 45fps on.
 */

/**
 * The glow profile, as data. A hot near-white core falling off to nothing, with a wide soft skirt —
 * the skirt is what makes a dense cluster read as a glow rather than as a row of dots.
 *
 * Offsets and alphas are frozen here rather than baked into the painter, because this is the shape
 * an eye notices: too tight and the particles look like confetti, too loose and the screen washes
 * out into mush. Change it here, not in the paint code.
 */
export const GLOW_STOPS = Object.freeze([
  Object.freeze({ offset: 0.0, alpha: 1.0, lightness: 1.0 }),
  Object.freeze({ offset: 0.18, alpha: 0.85, lightness: 0.86 }),
  Object.freeze({ offset: 0.42, alpha: 0.38, lightness: 0.62 }),
  Object.freeze({ offset: 0.7, alpha: 0.1, lightness: 0.48 }),
  Object.freeze({ offset: 1.0, alpha: 0.0, lightness: 0.4 }),
]);

/** Sprite resolution in px. 64 is plenty for an additive blob: there is no detail to lose, and a
 *  256px sprite would cost boot time and texture memory to look identical. */
export const GLOW_SIZE = 64;

/** Default canvas factory: the only place in `src/render/` that reaches for a DOM canvas. */
function domCanvas(size) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  return c;
}

/** `hsl()` as a string the 2D context understands. No allocation concerns: this runs at boot. */
function hsl(lightness, alpha) {
  return `hsla(0, 0%, ${Math.round(lightness * 100)}%, ${alpha})`;
}

/**
 * Paint the glow sprite into a canvas and return it.
 *
 * The returned canvas is what gets wrapped in a texture; the context is not kept. A factory that
 * hands back something without a 2D context is a configuration error and throws — a silently blank
 * glow is the kind of bug that survives to a kiosk.
 *
 * @param {object} [opts]
 * @param {number} [opts.size] sprite resolution in px
 * @param {(size:number)=>object} [opts.canvasFactory] defaults to a DOM canvas
 * @param {number} [opts.tint] hue in degrees applied to the whole sprite (0 = white glow)
 */
export function makeGlowCanvas(opts = {}) {
  const size = opts.size || GLOW_SIZE;
  const factory = opts.canvasFactory || domCanvas;
  const tint = opts.tint ?? 0;

  const canvas = factory(size);
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx || typeof ctx.createRadialGradient !== 'function') {
    throw new Error('MASH glow: canvas factory did not return a 2D context');
  }

  const half = size / 2;
  /* radius reaches past the half-size so the outermost stop (alpha 0) lands outside the quad's
   * corner: sampling the very corner of the sprite must not produce a visible square edge. */
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half * Math.SQRT2);
  for (const stop of GLOW_STOPS) {
    /* Tinting shifts the hue rather than shipping a sprite per palette colour: one texture serves
     * every palette, which matters when a spectacle can swap the palette mid-show. */
    const colour = tint
      ? `hsla(${tint}, 90%, ${Math.round(stop.lightness * 100)}%, ${stop.alpha})`
      : hsl(stop.lightness, stop.alpha);
    grad.addColorStop(stop.offset, colour);
  }

  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return canvas;
}

/**
 * The sprite as a three.js texture. Kept out of `three-scene.js` so the glow's *shape* stays
 * testable in node while only this one line needs a real GPU-backed upload.
 *
 * `THREE` is injected rather than imported: this module stays importable in node without pulling in
 * 750KB of renderer for a function that only matters in the browser.
 */
export function makeGlowTexture(THREE, opts = {}) {
  const canvas = makeGlowCanvas(opts);
  const tex = new THREE.CanvasTexture(canvas);
  /* Additive blending wants the sprite's alpha in the alpha channel and nothing premultiplied. */
  tex.premultiplyAlpha = false;
  tex.needsUpdate = true;
  return tex;
}
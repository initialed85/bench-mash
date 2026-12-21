/**
 * MASH — particle buffers: the bridge between the effect model's pool and the GPU.
 *
 * This module owns no simulation. #4's model integrates motion and life inside `update(dt, t)` and
 * exposes its live particles through a frozen, zero-allocation contract; this file does exactly one
 * thing per frame — walk that contract and copy the renderable fields into preallocated typed arrays
 * that back instanced attributes. Nothing else in the frame loop allocates.
 *
 * Why the copy exists at all, when the model already has the data: the model's pool is a *free
 * list*, so live particles are scattered across 8000 slots and the GPU needs them contiguous with
 * `instanceCount = n`. Compacting is also what enforces the budget on the draw side without the
 * renderer ever recomputing one — `liveCap` is *injected*, computed by the model from
 * `state.quality`, because two copies of the same formula drift and the symptom is particles that
 * simulate but never draw.
 *
 * Purity (AGENTS.md): no WebGL, no DOM, no three.js import. The typed arrays are plain, so
 * `node --test tools/render.test.mjs` can drive the real compaction path with a fake pool and no
 * GPU. `three-scene.js` wraps these arrays in instanced attributes; because
 * `InstancedBufferAttribute` wraps a caller-owned array, the identity of every array below is
 * stable for the session, which is what makes the zero-reallocation check assertable rather than
 * aspirational.
 */

/** DESIGN.md "Performance budget": hard ceiling 8k. Allocated once, at this size, forever. */
export const PARTICLE_CAP = 8000;

/** DESIGN.md: emoji sprites, hard ceiling 600 active. #4 enforces the same number in the model, so
 *  the two agree by contract rather than by being configured twice. */
export const EMOJI_CAP = 600;

/** Scratch used by the colour reader so reading a particle never allocates. */
const colourScratch = { h: 0, s: 0, l: 0 };

/**
 * Allocate every buffer the show needs, once. Call at boot; never call again.
 *
 * @param {object} [opts]
 * @param {number} [opts.particleCap] override for tests only
 * @param {number} [opts.emojiCap] override for tests only
 */
export function createParticleBuffers(opts = {}) {
  const particleCap = opts.particleCap ?? PARTICLE_CAP;
  const emojiCap = opts.emojiCap ?? EMOJI_CAP;

  return {
    particleCap,
    emojiCap,

    /* Position is interleaved (x,y per instance) because that is what a `vec2` instanced attribute
     * wants: one upload, one `needsUpdate`, and no per-frame interleave loop. Colour stays as three
     * separate single-component arrays — three pointers is cheaper than doubling hue's storage. */
    ppos: new Float32Array(particleCap * 2),
    psize: new Float32Array(particleCap),
    phue: new Float32Array(particleCap),
    psat: new Float32Array(particleCap),
    plum: new Float32Array(particleCap),
    plife: new Float32Array(particleCap),

    epos: new Float32Array(emojiCap * 2),
    escale: new Float32Array(emojiCap),
    espin: new Float32Array(emojiCap),
    eglyph: new Float32Array(emojiCap),
    elife: new Float32Array(emojiCap),

    /** Instance counts for this frame. Mutated in place: a fresh object per frame would put
     *  allocations back into the loop we just spent this whole file avoiding. */
    counts: { particles: 0, emoji: 0 },

    /** Every attribute array, for the identity-stability assertion. */
    arrays() {
      return [
        this.ppos, this.psize, this.phue, this.psat, this.plum, this.plife,
        this.epos, this.escale, this.espin, this.eglyph, this.elife,
      ];
    },
  };
}

/**
 * RGB [0,1] -> HSL in the shader's units: h in [0,1] (the particle fragment shader's hsl2rgb
 * multiplies by 6 and wraps), s and l in [0,1]. Allocation-free: writes into the given scratch.
 *
 * Why this exists: #4's model resolves the live palette to RGB at spawn time (`p.r/p.g/p.b`), and
 * the GPU path wants HSL because the shader converts back to RGB itself. Without this bridge every
 * model particle read as grey (all three HSL fields defaulting to 0) — ticket 7's reconciliation.
 */
function rgbToHsl(r, g, b, out) {
  const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const l = (max + min) * 0.5;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  out.h = h;
  out.s = s;
  out.l = l;
  return out;
}

/** Read a particle's colour into the shared scratch. Accepts an `{h,s,l}` object, the three loose
 *  fields, or #4's packed RGB (`p.r/p.g/p.b`), because #4's frozen field set names the data but not
 *  its shape, and I would rather absorb that here than have the model reshape for me. */
function readColour(p) {
  const c = p.colour || p.color;
  if (c && typeof c === 'object') {
    colourScratch.h = c.h ?? 0;
    colourScratch.s = c.s ?? 0;
    colourScratch.l = c.l ?? 0.5;
    return colourScratch;
  }
  /* #4's model carries packed RGB (palette HSL -> rgb at spawn). Convert to the shader's HSL.
   * Checked before the loose fields so a model particle never falls through to grey. */
  if (typeof p.r === 'number' && typeof p.g === 'number' && typeof p.b === 'number') {
    return rgbToHsl(p.r, p.g, p.b, colourScratch);
  }
  colourScratch.h = p.hue ?? 0;
  colourScratch.s = p.sat ?? 0;
  colourScratch.l = p.lum ?? 0.5;
  return colourScratch;
}

/**
 * Compact one frame's worth of live particles into the buffers.
 *
 * @param {object} model #4's model (or a test double): `liveCount` plus `pool[i]`/`liveAt(i)`
 * @param {object} buffers from `createParticleBuffers`
 * @param {object} opts
 * @param {number} opts.liveCap the model's budget — injected, never recomputed here
 * @param {{worldWidth:number, worldHeight:number}} opts.view world extents the normalised
 *   [0,1] position space maps onto (recomputed on resize; the model never knows about it)
 * @param {number} [opts.emojiKind] which kind routes to the emoji mesh (default `'emoji'`)
 * @returns {object} `buffers.counts`, mutated in place
 */
export function syncParticles(model, buffers, opts) {
  const { liveCap, view } = opts;
  const emojiKind = opts.emojiKind ?? 'emoji';
  const counts = buffers.counts;

  const cap = buffers.particleCap;
  const ecap = buffers.emojiCap;
  const budget = Math.max(0, Math.min(liveCap | 0, cap));

  const liveCount = model.liveCount | 0;
  const pool = model.pool;
  const liveAt = typeof model.liveAt === 'function' ? model.liveAt : null;

  let n = 0;   /* particles written */
  let e = 0;   /* emoji written */
  const halfW = view.worldWidth * 0.5;
  const halfH = view.worldHeight * 0.5;

  for (let i = 0; i < liveCount; i++) {
    if (n >= budget) break; /* budget is spent; the rest of the pool is invisible this frame */

    const p = liveAt ? liveAt(i) : pool[i];
    if (!p) continue; /* a recycled slot the model has not populated yet */

    const life = p.life ?? 0;
    /* life <= 0 is a free slot under either reading of the pool: packed-live or free-list. Under
     * both, a particle with no life left is invisible, so skipping it is correct either way. */
    if (life <= 0) continue;

    const maxLife = p.maxLife > 0 ? p.maxLife : 1;
    const life01 = life / maxLife;
    const kind = p.kind;

    /* Emoji go to their own mesh: they need an atlas and rotation, particles do not. Splitting
     * them here is what keeps the show at two instanced draw calls instead of one per effect kind. */
    if (kind === emojiKind) {
      if (e >= ecap) continue;
      const eb = e * 2;
      buffers.epos[eb] = ((p.x ?? 0) - 0.5) * view.worldWidth;
      buffers.epos[eb + 1] = ((p.y ?? 0) - 0.5) * view.worldHeight;
      buffers.escale[e] = p.size ?? 1;
      buffers.espin[e] = p.spin ?? 0;
      buffers.eglyph[e] = p.glyph ?? 0;
      buffers.elife[e] = life01;
      e++;
      continue;
    }

    const c = readColour(p);
    const b = n * 2;
    buffers.ppos[b] = ((p.x ?? 0) - 0.5) * view.worldWidth;
    buffers.ppos[b + 1] = ((p.y ?? 0) - 0.5) * view.worldHeight;
    buffers.psize[n] = p.size ?? 0.1;
    buffers.phue[n] = c.h;
    buffers.psat[n] = c.s;
    buffers.plum[n] = c.l;
    buffers.plife[n] = life01;
    n++;
  }

  counts.particles = n;
  counts.emoji = e;
  return counts;
}

/**
 * Copy the emoji layer's dense live range into the emoji buffers.
 *
 * Emoji do NOT travel through the model's pool: `src/effects/emoji.js` keeps its own SoA store —
 * one contiguous live range, its own integration, its own glyph assignment from the atlas — and
 * this is the only bridge from that store to the GPU side. The registered `emoji` effect handler
 * spawns into the layer and returns count 0 to the model (see main.js), so `syncParticles` never
 * sees an emoji-kind particle in this show; call this AFTER it, since the layer owns `counts.emoji`.
 *
 * Same world transform as `syncParticles` — normalised [0,1], y=0 at the BOTTOM (the renderer's
 * convention, pinned by render.test.mjs; main.js flips the router's y=0-at-top before pushing) —
 * so both instanced meshes agree on where the toddler's finger is.
 *
 * @param {object} layer a `createEmojiLayer()` store (or a test double with the same fields)
 * @param {object} buffers from `createParticleBuffers`
 * @param {{worldWidth:number, worldHeight:number}} view same extents as `syncParticles`
 * @returns {object} `buffers.counts`, mutated in place
 */
export function syncEmojiLayer(layer, buffers, view) {
  const counts = buffers.counts;
  const ecap = buffers.emojiCap;
  const n = Math.min(layer.liveCount | 0, ecap);

  for (let i = 0; i < n; i++) {
    const maxLife = layer.maxLife[i] > 0 ? layer.maxLife[i] : 1;
    const life01 = layer.life[i] / maxLife;
    const b = i * 2;
    buffers.epos[b] = ((layer.x[i] ?? 0) - 0.5) * view.worldWidth;
    buffers.epos[b + 1] = ((layer.y[i] ?? 0) - 0.5) * view.worldHeight;
    buffers.escale[i] = layer.scale[i];
    buffers.espin[i] = layer.rot[i];
    buffers.eglyph[i] = layer.glyph[i];
    buffers.elife[i] = life01 < 0 ? 0 : life01 > 1 ? 1 : life01;
  }

  counts.emoji = n;
  return counts;
}

/**
 * Read the packed position of instance `i` out of the interleaved buffer, as a plain `{x,y}`.
 * Used by tests and by the headless assertions; the GPU path never calls this.
 */
export function particleAt(buffers, i) {
  return { x: buffers.ppos[i * 2], y: buffers.ppos[i * 2 + 1] };
}
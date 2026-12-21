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

/** Read a particle's colour into the shared scratch. Accepts either an `{h,s,l}` object or the
 *  three loose fields, because #4's frozen field set names the data but not its shape, and I would
 *  rather absorb that here than have the model reshape for me. */
function readColour(p) {
  const c = p.colour || p.color;
  if (c && typeof c === 'object') {
    colourScratch.h = c.h ?? 0;
    colourScratch.s = c.s ?? 0;
    colourScratch.l = c.l ?? 0.5;
    return colourScratch;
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
 * Read the packed position of instance `i` out of the interleaved buffer, as a plain `{x,y}`.
 * Used by tests and by the headless assertions; the GPU path never calls this.
 */
export function particleAt(buffers, i) {
  return { x: buffers.ppos[i * 2], y: buffers.ppos[i * 2 + 1] };
}
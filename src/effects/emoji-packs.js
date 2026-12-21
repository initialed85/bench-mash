/**
 * MASH — curated emoji packs (ticket 6).
 *
 * PURE by contract (AGENTS.md): no DOM, no canvas, no clock reads, and no `Math.random()` — every
 * random draw comes from an injected `rng` so a session replays identically from its seed. This file
 * is data plus pure selection functions; the canvas work that turns a glyph into pixels lives in
 * `src/render/emoji-atlas.js`, which is allowed to touch the platform and this file is not.
 *
 * Two rules that exist to protect the atlas contract with the renderer (#5), and both are asserted
 * by `tools/emoji.test.mjs` rather than left to good intentions:
 *
 *  1. **One glyph = one code point.** Packs contain no ZWJ clusters, variation selectors or
 *     regional-indicator pairs. The atlas maps a glyph index to exactly one 128px cell, so a
 *     multi-codepoint cluster would either be measured twice or render as a run of separate
 *     boxes. Emoji that need a joiner are simply not in these packs.
 *  2. **The shape-only pack is a fallback, not a choice.** `pickPackIndex()` never returns it. It
 *     exists for platforms with no emoji font at all (bare Linux kiosks — the common failure, less
 *     common on iPad/Android), where the atlas substitutes vector shapes for glyphs. See
 *     `resolveActivePack()`.
 */

/**
 * A pack is `{ id, name, glyphs }` for an emoji pack, or `{ id, name, shapes }` for the fallback.
 * Glyph strings are single code points by rule 1 above.
 */

const animals = {
  id: 'animals',
  name: 'Animals',
  glyphs: ['🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔'],
};

const vehicles = {
  id: 'vehicles',
  name: 'Vehicles',
  glyphs: ['🚗', '🚕', '🚙', '🚌', '🚓', '🚑', '🚒', '🚚', '🚜', '🏍', '🛵', '🚲', '🛴', '✈', '⛵', '🚁'],
};

const dinosaurs = {
  id: 'dinosaurs',
  name: 'Dinosaurs',
  /* There are only two real dinosaur emoji, so this pack is "things that go bump in the
   * Mesozoic": the two dinos plus dragons, lizards, tortoises and the odd fossil. A toddler does
   * not audit the taxonomy; a pack of two glyphs would repeat on screen within a second. */
  glyphs: ['🦕', '🦖', '🐉', '🦎', '🐊', '🐢', '🦣', '🦤', '🦴', '🐾', '🌋', '☄'],
};

const food = {
  id: 'food',
  name: 'Food',
  glyphs: ['🍎', '🍌', '🍇', '🍓', '🍒', '🍑', '🍍', '🥝', '🍉', '🥕', '🌽', '🍞', '🧀', '🍕', '🍩', '🍦'],
};

const space = {
  id: 'space',
  name: 'Space',
  glyphs: ['🚀', '🛸', '🌍', '🌎', '🌕', '🌖', '⭐', '🌟', '✨', '🪐', '☄', '🌌'],
};

const faces = {
  id: 'faces',
  name: 'Faces',
  glyphs: ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '😊', '😍', '🤩', '😎', '🤪', '🤗', '🥳'],
};

const seaCreatures = {
  id: 'sea',
  name: 'Sea creatures',
  glyphs: ['🐙', '🦑', '🦐', '🦞', '🦀', '🐠', '🐟', '🐡', '🦈', '🐬', '🐳', '🐋', '🦭', '🐢'],
};

/**
 * The shape-only fallback pack. Cell *index* is what the renderer consumes (a glyph index maps to a
 * UV rect), so a shape pack needs no glyph strings at all — the atlas draws these with vector path
 * ops, which every 2D canvas implements, and therefore cannot tofu.
 */
const shapes = {
  id: 'shapes',
  name: 'Shapes (fallback)',
  shapes: ['circle', 'triangle', 'square', 'star', 'heart', 'diamond'],
};

/** The curated packs a session chooses from. Frozen: a pack list that mutates would break replay. */
export const EMOJI_PACKS = Object.freeze([animals, vehicles, dinosaurs, food, space, faces, seaCreatures]);

/** The pack substituted when the platform has no usable emoji font. */
export const SHAPE_PACK = Object.freeze(shapes);

/** Every pack the atlas will ever be asked to draw, fallback included. */
export const ALL_PACKS = Object.freeze([...EMOJI_PACKS, shapes]);

/** Index of the fallback pack in `ALL_PACKS` — callers that hold an index need this to test for it. */
export const SHAPE_PACK_INDEX = EMOJI_PACKS.length;

/**
 * Draw a random curated pack, per DESIGN's "each session picks a random pack". The fallback is
 * deliberately excluded: choosing shapes at random would mean most sessions on a normal laptop get
 * shapes instead of emoji.
 *
 * @param rng an injected rng exposing `int(n)` (t4's `src/rng.js` shape) — never `Math.random`.
 * @returns {number} index into `EMOJI_PACKS`.
 */
export function pickPackIndex(rng) {
  if (!rng || typeof rng.int !== 'function') {
    throw new TypeError('pickPackIndex needs an rng with int(n) — inject one, do not reach for Math.random');
  }
  return rng.int(EMOJI_PACKS.length);
}

/**
 * The pack to actually draw: the chosen one, or the shape-only pack when the platform tofu'd.
 *
 * @param {number} index index into `EMOJI_PACKS` (as stored in `state.pack`).
 * @param {{ tofu?: boolean }} opts `tofu` is the atlas verdict from boot.
 */
export function resolveActivePack(index, opts = {}) {
  if (opts.tofu) return shapes;
  /* Normalise the index the way `rangeForPack` does: JS `%` keeps the sign of the dividend, so
   * `-3 % 7` is `-3` and `EMOJI_PACKS[-3]` is undefined. `state.pack` is persisted to localStorage
   * and can be stale or hand-edited, so a negative or non-integer index has to wrap rather than
   * quietly falling through to the first pack. */
  const n = EMOJI_PACKS.length;
  const i = Number.isInteger(index) ? ((index % n) + n) % n : 0;
  return EMOJI_PACKS[i];
}

/**
 * Big events sometimes swap the pack mid-show (DESIGN: "big events sometimes swap the pack
 * mid-show"). Pure and rng-driven so the swap is part of the replayable seed.
 *
 * Never returns the current pack: a "swap" that lands on the same pack is a no-op that looks like a
 * bug from the outside, and at this size (7 packs) there is no reason to allow it.
 *
 * @param {number} chance 0..1 — how often a big event actually swaps.
 * @returns {number|null} the new pack index, or null when this event does not swap.
 */
export function maybeSwapPack(rng, currentIndex, chance = 0.5) {
  if (!rng || typeof rng.int !== 'function' || typeof rng.chance !== 'function') {
    throw new TypeError('maybeSwapPack needs an rng with int(n) and chance(p)');
  }
  if (!rng.chance(chance)) return null;
  const count = EMOJI_PACKS.length;
  const current = ((currentIndex % count) + count) % count;
  let next = rng.int(count);
  /* Rejection-sample the same index rather than looping unboundedly on a pathological rng. */
  let guard = 0;
  while (next === current && guard++ < 8) next = rng.int(count);
  return next === current ? null : next;
}

/** The glyphs of a pack, or its shape kinds — the one accessor the atlas needs either way. */
export function packCells(pack) {
  if (!pack) return [];
  return pack.shapes || pack.glyphs || [];
}

/** True for the shape-only fallback. */
export function isShapePack(pack) {
  return !!(pack && pack.shapes);
}
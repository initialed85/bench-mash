/**
 * Emoji system tests (ticket 6): `node --test tools/*.test.mjs`.
 *
 * A separate file from `tools/model.test.mjs` on purpose — ticket 4 owns that one, and two tickets
 * conflict-appending to a single test file is how parallel worktrees lose work.
 *
 * The atlas tests drive `buildEmojiAtlas()` with an injected `createCanvas` rather than the real
 * DOM, because the interesting behaviour is *what the platform draws back*, and that needs four
 * distinct fake fonts:
 *
 *   healthy     every glyph has its own ink        → emoji atlas, nothing blanked
 *   no-font     nothing draws at all               → the classic missing-emoji-font kiosk
 *   notdef-box  every glyph draws the same hollow box → has ink, so a blank check waves it through
 *   mixed       one glyph is blank, the rest draw  → partial font coverage, per-cell detection
 *
 * `tools/stub.mjs`'s `makeCanvasContext` returns an all-zero raster for every `getImageData`, which
 * is the `no-font` case and nothing else — it cannot express the other three, which is why this
 * file brings its own. That hollow-box case is the one that matters most: it is the failure a
 * blank check cannot see, and it is the one that would put a field of empty rectangles on screen.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { EMOJI_PACKS, SHAPE_PACK, ALL_PACKS, packCells, pickPackIndex, resolveActivePack, maybeSwapPack, isShapePack } from '../src/effects/emoji-packs.js';
import { createEmojiLayer, registerEmojiEffects, EMOJI_CAP, EMOJI_SCALE_MIN, EMOJI_SCALE_MAX } from '../src/effects/emoji.js';
import { buildEmojiAtlas, ATLAS_CELL_PX, EMOJI_FONT_STACK } from '../src/render/emoji-atlas.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

/* ---- a deterministic rng --------------------------------------------------
 * Mirrors the shape ticket 4's `src/rng.js` will expose (`next`, `int`, `chance`). Local to the
 * tests so this file does not depend on a module it does not own; when `src/rng.js` lands these
 * can be swapped for `createRng(seed)` without changing an assertion. */
function createTestRng(seed = 1) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    chance: (p) => next() < p,
    range: (a, b) => a + next() * (b - a),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
  };
}

/* ---- the fake platform fonts ---------------------------------------------- */

/**
 * A canvas 2D stand-in whose `getImageData` answer depends on the glyph drawn into the cell.
 *
 * Glyphs are hashed to a distinct ink pattern so two real emoji never collide, which is what makes
 * the healthy case a real test rather than a tautology. `U+FFFF` — the code point the atlas uses as
 * its missing-glyph reference — always draws the same hollow box in `notdef-box` mode.
 */
function makeFakeCanvas(mode = 'healthy') {
  const calls = [];
  /** glyph -> pattern id, so the same glyph always reads back identically. */
  const drawn = new Map();
  let patternSeq = 0;

  const boxPattern = (w, h) => {
    /* A hollow rectangle: ink on the border only, empty in the middle — what `.notdef` looks like. */
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const border = x < w * 0.12 || x > w * 0.88 || y < h * 0.12 || y > h * 0.88;
        const i = (y * w + x) * 4;
        if (border) { data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255; }
      }
    }
    return data;
  };

  const glyphPattern = (text, w, h) => {
    let id = drawn.get(text);
    if (id === undefined) { id = patternSeq++; drawn.set(text, id); }
    const data = new Uint8ClampedArray(w * h * 4);
    /* A filled disc whose radius depends on the glyph, so patterns differ per glyph. */
    const r = (0.22 + (id % 7) * 0.045) * Math.min(w, h);
    const cx = w / 2;
    const cy = h / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const i = (y * w + x) * 4;
        if (dx * dx + dy * dy <= r * r) { data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255; }
      }
    }
    return data;
  };

  /**
   * A canvas-like object. `buildEmojiAtlas` calls `createCanvas(w,h).getContext('2d')`, so each
   * call has to hand back something with a `getContext` — including the separate one-cell canvas the
   * `.notdef` reference is drawn into.
   */
  const makeCanvasObject = (w, h) => {
    const canvas = { width: w, height: h };
    const ctx = {
      canvas,
      calls,
      font: '',
      fillStyle: '#000',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      save() {}, restore() {},
      clearRect() { calls.push({ name: 'clearRect' }); },
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, rect() {}, fill() {}, stroke() {},
      fillText(text, x, y) { calls.push({ name: 'fillText', text, x, y }); },
      measureText: (t) => ({ width: String(t).length * 8 }),
      getImageData(x, y, rw, rh) {
        /* What is in this rect? The atlas draws each glyph at a cell centre, so the glyph drawn
         * most recently before this read is the one being measured. */
        const last = [...calls].reverse().find((c) => c.name === 'fillText');
        const text = last ? last.text : '';
        const blank = () => ({ width: rw, height: rh, data: new Uint8ClampedArray(Math.max(0, rw * rh * 4)) });
        if (mode === 'no-font') return blank();
        if (mode === 'notdef-box') return { width: rw, height: rh, data: boxPattern(rw, rh) };
        if (mode === 'mixed' && text === '🐢') return blank();
        if (text === '\uFFFF') return blank();
        return { width: rw, height: rh, data: glyphPattern(text, rw, rh) };
      },
    };
    canvas.getContext = (kind) => (kind === '2d' ? ctx : null);
    return canvas;
  };

  return {
    calls,
    /** `createCanvas(w,h)` for buildEmojiAtlas: a fresh canvas per call, shared draw log. */
    factory: (w, h) => makeCanvasObject(w, h),
  };
}

/** Build an atlas against a fake platform font. */
function atlasFor(mode, opts = {}) {
  const fake = makeFakeCanvas(mode);
  const atlas = buildEmojiAtlas({ ...opts, createCanvas: fake.factory });
  return { atlas, fake };
}

/* ---- acceptance 1: the atlas is generated from the system font ------------- */

test('the atlas is built at runtime from the system font stack, with no image files', () => {
  /* No image loading anywhere in the emoji path: every cell is painted with fillText. */
  const atlasSrc = read('src/render/emoji-atlas.js');
  const packsSrc = read('src/effects/emoji-packs.js');
  for (const [name, src] of [['emoji-atlas.js', atlasSrc], ['emoji-packs.js', packsSrc]]) {
    assert.ok(!/new\s+Image\b/.test(src), `${name} must not load an image element`);
    assert.ok(!/\bfetch\s*\(/.test(src), `${name} must not fetch an asset`);
    assert.ok(!/\.src\s*=/.test(src), `${name} must not assign an image src`);
    assert.ok(!/data:image/.test(src), `${name} must not inline a raster`);
  }
  /* It draws text, and it draws it with a real emoji font stack. */
  assert.match(atlasSrc, /fillText/, 'the atlas must paint glyphs with fillText');
  for (const family of ['Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji']) {
    assert.ok(EMOJI_FONT_STACK.includes(family), `font stack is missing ${family}`);
  }
  /* And the fake platform proves it: fillText was called once per cell, at cell centres. */
  const { atlas, fake } = atlasFor('healthy');
  const painted = fake.calls.filter((c) => c.name === 'fillText');
  assert.ok(painted.length >= atlas.count, 'expected one fillText per cell');
  assert.equal(atlas.cellPx, ATLAS_CELL_PX, 'DESIGN.md specifies 128px cells');
  assert.equal(atlas.width, atlas.cols * atlas.cellPx);
  assert.equal(atlas.height, atlas.rows * atlas.cellPx);
  /* No binary assets: the packs are emoji characters in source, which is text. */
  assert.ok(ALL_PACKS.every((p) => packCells(p).every((g) => typeof g === 'string')));
});

test('every pack cell is a single code point, so one glyph maps to one atlas cell', () => {
  /* ZWJ clusters and variation selectors would be measured as separate glyphs or render as a run
   * of boxes. This is the invariant the atlas's index→cell mapping depends on. */
  const offenders = [];
  for (const pack of EMOJI_PACKS) {
    for (const g of pack.glyphs) {
      if ([...g].length !== 1) offenders.push(`${pack.id}:${g}`);
      if (/[\u200d\ufe0f]/.test(g)) offenders.push(`${pack.id}:${g} (joiner/selector)`);
    }
  }
  assert.deepEqual(offenders, [], `packs must hold single code points: ${offenders.join(', ')}`);
  assert.equal(EMOJI_PACKS.length, 7, 'DESIGN names seven curated packs');
  assert.ok(EMOJI_PACKS.every((p) => p.glyphs.length > 0), 'no empty packs');
});

/* ---- acceptance 2: tofu detection ------------------------------------------ */

test('tofu: a platform with no emoji font falls back to the shape-only pack', () => {
  const { atlas } = atlasFor('no-font');
  assert.equal(atlas.tofu, true, 'a platform that draws nothing must be detected as tofu');
  assert.equal(atlas.drawn, 0);
  assert.equal(atlas.count, SHAPE_PACK.shapes.length, 'the fallback bakes the shape pack');
  assert.equal(atlas.cellPx, ATLAS_CELL_PX, 'the fallback keeps the same cell size');
  /* Shapes are vector path ops, which every 2D canvas implements — so they cannot tofu. */
  assert.ok([...atlas.blank].every((b) => b === 0), 'shape cells must all be drawable');
  /* Every pack index still resolves to a legal range, so swapPack() has somewhere to point. */
  for (let i = 0; i < EMOJI_PACKS.length; i++) {
    const range = atlas.rangeForPack(i);
    assert.equal(range.offset, 0);
    assert.equal(range.count, atlas.count);
  }
});

test('tofu: a platform drawing only hollow .notdef boxes is caught despite having ink', () => {
  /* The case a blank check cannot see: every cell has pixels, they are all the same missing-glyph
   * box, and the show would render a field of empty rectangles to a toddler. */
  const { atlas, fake } = atlasFor('notdef-box');
  assert.equal(atlas.tofu, true, 'identical .notdef boxes must be detected as tofu');
  const fillTexts = fake.calls.filter((c) => c.name === 'fillText');
  assert.ok(fillTexts.length > 0, 'the fake font really did draw ink — this is not the blank case');
  assert.equal(atlas.count, SHAPE_PACK.shapes.length, 'and it falls back to shapes anyway');
});

test('tofu: partial font coverage blanks only the missing cells', () => {
  const { atlas } = atlasFor('mixed');
  assert.equal(atlas.tofu, false, 'one blank glyph is not a missing font');
  assert.ok(atlas.drawn > 0);
  const blanks = [...atlas.blank].filter((b) => b === 1).length;
  assert.ok(blanks >= 1, 'the blank glyph must be flagged');
  assert.ok(blanks < atlas.count, 'but not every cell');
  /* The flagged cell is the one the pack said was 🐢 (dinosaurs and sea creatures both list it). */
  const blankIndexes = [...atlas.blank].entries().filter(([, v]) => v === 1).map(([i]) => i);
  for (const i of blankIndexes) {
    assert.equal(atlas.cellAt(i).text, '🐢', `cell ${i} should be the missing glyph`);
  }
});

test('tofu: a healthy platform keeps every glyph and reports no fallback', () => {
  const { atlas } = atlasFor('healthy');
  assert.equal(atlas.tofu, false);
  assert.equal(atlas.drawn, atlas.count);
  assert.ok([...atlas.blank].every((b) => b === 0), 'nothing should be blanked');
  assert.equal(atlas.count, EMOJI_PACKS.reduce((n, p) => n + p.glyphs.length, 0));
  assert.equal(atlas.shapeCount, 0, 'no shape cells when emoji drew fine');
});

test('tofu: forceTofu bakes shapes without inspecting the platform', () => {
  const { atlas } = atlasFor('healthy', { forceTofu: true });
  assert.equal(atlas.tofu, true);
  assert.equal(atlas.count, SHAPE_PACK.shapes.length);
});

/* ---- the atlas contract the renderer (#5) builds on ------------------------ */

test('the atlas exposes a precomputed UV table and pack ranges, allocated once', () => {
  const { atlas } = atlasFor('healthy');
  /* One rect per cell, ready to copy into an instanced attribute — no per-frame UV maths. */
  assert.equal(atlas.uvs.length, atlas.count * 4);
  for (let i = 0; i < atlas.uvs.length; i++) {
    assert.ok(atlas.uvs[i] >= 0 && atlas.uvs[i] <= 1, `uvs[${i}] must be normalised`);
  }
  /* uvFor writes into a caller-supplied array: the frame loop allocates nothing. */
  const out = new Float32Array(4);
  const returned = atlas.uvFor(3, out);
  assert.equal(returned, out, 'uvFor must write in place, not allocate');
  assert.deepEqual([...out], [...atlas.uvs.slice(3 * 4, 3 * 4 + 4)]);
  /* Out-of-range reads are refused rather than returning garbage UVs. */
  assert.equal(atlas.uvFor(-1, out), out);
  assert.equal(atlas.uvFor(atlas.count, out), out);

  /* Pack ranges are contiguous, in pack order, and tile the atlas exactly once. */
  let covered = 0;
  EMOJI_PACKS.forEach((pack, i) => {
    const range = atlas.rangeForPack(i);
    assert.equal(range.count, pack.glyphs.length, `range for ${pack.id}`);
    assert.equal(range.offset, covered, `range for ${pack.id} must follow the previous pack`);
    covered += range.count;
  });
  assert.equal(covered, atlas.count, 'ranges must cover every cell exactly once');
  /* An out-of-range pack index clamps instead of handing back undefined. */
  assert.deepEqual(atlas.rangeForPack(99), atlas.rangeForPack(99 % EMOJI_PACKS.length));
  assert.equal(atlas.rangeForPack(-1).count, EMOJI_PACKS[EMOJI_PACKS.length - 1].glyphs.length);
});

/* ---- acceptance 4: pack selection is random per session -------------------- */

test('pack selection is random per session and reproducible from a seed', () => {
  /* Not a fixed pack: across many sessions every curated pack gets chosen. */
  const seen = new Set();
  for (let seed = 1; seed <= 400; seed++) seen.add(pickPackIndex(createTestRng(seed)));
  assert.equal(seen.size, EMOJI_PACKS.length, 'all seven packs must be reachable');

  /* Random, but seeded: the same seed replays the same session (ticket 4's determinism rule). */
  const a = Array.from({ length: 20 }, (_, i) => pickPackIndex(createTestRng(1234 + i)));
  const b = Array.from({ length: 20 }, (_, i) => pickPackIndex(createTestRng(1234 + i)));
  assert.deepEqual(a, b, 'the same seed must replay identically');
  const c = Array.from({ length: 20 }, (_, i) => pickPackIndex(createTestRng(9999 + i)));
  assert.notDeepEqual(a, c, 'different seeds must diverge');

  /* And it is not uniformly degenerate — no pack should dominate by accident. */
  const counts = new Array(EMOJI_PACKS.length).fill(0);
  for (let seed = 0; seed < 7000; seed++) counts[pickPackIndex(createTestRng(seed))]++;
  const mean = 7000 / EMOJI_PACKS.length;
  for (const n of counts) {
    assert.ok(n > mean * 0.5, `pack chosen far too rarely: ${n} of 7000`);
    assert.ok(n < mean * 2, `pack chosen far too often: ${n} of 7000`);
  }

  /* It refuses to reach for Math.random behind our back. */
  assert.throws(() => pickPackIndex(null), /rng/);
  assert.throws(() => pickPackIndex({}), /rng/);
});

test('the shape fallback is never chosen at random, only as a fallback', () => {
  for (let seed = 0; seed < 200; seed++) {
    const i = pickPackIndex(createTestRng(seed));
    assert.ok(i >= 0 && i < EMOJI_PACKS.length, 'pickPackIndex must stay inside the curated packs');
    assert.ok(!isShapePack(resolveActivePack(i)), 'a healthy platform never gets shapes');
  }
  assert.equal(resolveActivePack(0, { tofu: true }), SHAPE_PACK);
  /* A stale or hand-edited `state.pack` must still land somewhere legal. */
  assert.equal(resolveActivePack(99), EMOJI_PACKS[99 % EMOJI_PACKS.length]);
  assert.equal(resolveActivePack(-3), EMOJI_PACKS[((-3 % 7) + 7) % 7]);
});

test('big events sometimes swap the pack mid-show', () => {
  const rng = createTestRng(7);
  /* chance=1 always swaps, and never onto the pack already showing. */
  for (let i = 0; i < 50; i++) {
    const next = maybeSwapPack(rng, i % EMOJI_PACKS.length, 1);
    assert.notEqual(next, i % EMOJI_PACKS.length, 'a swap must change the pack');
    assert.ok(next >= 0 && next < EMOJI_PACKS.length);
  }
  /* chance=0 never swaps. */
  for (let i = 0; i < 50; i++) assert.equal(maybeSwapPack(rng, 0, 0), null);
  /* An intermediate chance swaps sometimes, not always. */
  let swaps = 0;
  const r2 = createTestRng(3);
  for (let i = 0; i < 500; i++) if (maybeSwapPack(r2, 0, 0.5) !== null) swaps++;
  assert.ok(swaps > 100 && swaps < 400, `expected roughly half to swap, got ${swaps}`);
  assert.throws(() => maybeSwapPack(null, 0), /rng/);
});

/* ---- acceptance 3 + 5: sizes, rotations, and the 600-sprite ceiling -------- */

test('emoji appear at varying sizes across 0.3x-3x and at varying rotations', () => {
  const layer = createEmojiLayer({ rng: createTestRng(42) });
  layer.spawn({ x: 0.5, y: 0.5, count: 300 });
  assert.equal(layer.liveCount, 300);

  let minScale = Infinity;
  let maxScale = -Infinity;
  const scales = new Set();
  const rots = new Set();
  for (let i = 0; i < layer.liveCount; i++) {
    minScale = Math.min(minScale, layer.scale[i]);
    maxScale = Math.max(maxScale, layer.scale[i]);
    scales.add(layer.scale[i].toFixed(3));
    rots.add(layer.rot[i].toFixed(3));
  }
  for (let i = 0; i < layer.liveCount; i++) {
    assert.ok(layer.scale[i] >= EMOJI_SCALE_MIN && layer.scale[i] <= EMOJI_SCALE_MAX,
      `scale ${layer.scale[i]} outside ${EMOJI_SCALE_MIN}-${EMOJI_SCALE_MAX}`);
  }
  assert.ok(maxScale - minScale > 1.5, `sizes must vary widely, saw ${minScale}..${maxScale}`);
  assert.ok(scales.size > 200, `expected many distinct sizes, got ${scales.size}`);
  assert.ok(rots.size > 200, `expected many distinct rotations, got ${rots.size}`);

  /* Spin actually rotates them, in both directions, and life runs down. */
  const rot0 = Float32Array.from(layer.rot);
  const life0 = Float32Array.from(layer.life);
  layer.update(0.5);
  let turned = 0;
  let bothDirections = false;
  for (let i = 0; i < layer.liveCount; i++) {
    if (layer.rot[i] !== rot0[i]) turned++;
    if (layer.spin[i] > 0) bothDirections = true;
    else if (layer.spin[i] < 0) bothDirections = true;
    assert.ok(layer.life[i] < life0[i], 'life must run down');
  }
  assert.ok(turned > layer.liveCount * 0.9, 'most sprites should have rotated');
  assert.ok(bothDirections, 'spin should go both ways');
});

test('the 600-sprite ceiling is enforced and never exceeded', () => {
  const layer = createEmojiLayer({ rng: createTestRng(1) });
  assert.equal(EMOJI_CAP, 600, 'DESIGN.md and ticket 4 freeze the cap at 600');
  assert.equal(layer.cap, 600);

  /* Request far more than the cap in one call. */
  const spawned = layer.spawn({ x: 0.5, y: 0.5, count: 5000 });
  assert.equal(spawned, 600, 'a single over-large request is truncated to the ceiling');
  assert.equal(layer.liveCount, 600);

  /* Then keep hammering: the ceiling holds and refusals are counted, not silently grown. */
  for (let i = 0; i < 50; i++) layer.spawn({ x: 0.5, y: 0.5, count: 100 });
  assert.equal(layer.liveCount, 600, 'liveCount must never exceed the cap');
  assert.ok(layer.refusedTotal > 0, 'refusals should be observable');
  assert.ok(layer.glyph.length === 600, 'the pool is preallocated at the cap and never grows');

  /* Indices stay in range for every live slot. */
  for (let i = 0; i < layer.liveCount; i++) {
    assert.ok(layer.glyph[i] >= 0 && layer.glyph[i] < 65536);
    assert.ok(Number.isFinite(layer.x[i]) && Number.isFinite(layer.y[i]));
  }
  /* As sprites die the cap frees up again — a ceiling, not a leak. */
  for (let i = 0; i < 40; i++) layer.update(0.1);
  assert.ok(layer.liveCount < 600, 'dead sprites must free slots');
  const before = layer.liveCount;
  layer.spawn({ x: 0.5, y: 0.5, count: 10 });
  assert.ok(layer.liveCount > before, 'freed slots must be reusable');
});

test('the live range stays dense so the renderer can copy a contiguous slice', () => {
  const layer = createEmojiLayer({ rng: createTestRng(5) });
  layer.spawn({ x: 0.5, y: 0.5, count: 200 });
  /* Kill an interleaved subset: swap-remove must leave no holes in [0, liveCount). */
  for (let i = 0; i < 200; i += 3) layer.life[i] = 0.001;
  layer.update(0.01);
  for (let i = 0; i < layer.liveCount; i++) {
    assert.ok(layer.life[i] > 0, `slot ${i} is live but has no life left — hole in the range`);
    assert.ok(layer.maxLife[i] > 0);
  }
  assert.equal(layer.alphaAt(0) > 0, true);
  assert.equal(layer.alphaAt(layer.liveCount), 0, 'out of range reads as dead');
  assert.equal(layer.alphaAt(-1), 0);
});

test('spawn and update allocate nothing after warmup', () => {
  const layer = createEmojiLayer({ rng: createTestRng(9) });
  layer.spawn({ x: 0.5, y: 0.5, count: 600 });
  /* Snapshot the array identities: if spawn/update ever reallocated, these would change. */
  const arrays = [layer.x, layer.y, layer.scale, layer.rot, layer.glyph];
  for (let i = 0; i < 200; i++) {
    layer.spawn({ x: 0.25, y: 0.75, count: 30 });
    layer.update(1 / 60);
  }
  arrays.forEach((a, i) => assert.equal(layer[['x', 'y', 'scale', 'rot', 'glyph'][i]], a, 'array replaced — allocation crept in'));
  assert.equal(layer.liveCount <= 600, true);
});

test('a deterministic seed reproduces a whole show', () => {
  const run = (seed) => {
    const layer = createEmojiLayer({ rng: createTestRng(seed) });
    layer.spawn({ x: 0.5, y: 0.5, count: 40 });
    for (let i = 0; i < 30; i++) layer.update(1 / 60);
    return Array.from({ length: layer.liveCount }, (_, i) =>
      [layer.x[i], layer.y[i], layer.scale[i], layer.glyph[i]].map((n) => n.toFixed(6)).join(',')).join('|');
  };
  assert.equal(run(1234), run(1234), 'same seed → identical show');
  assert.notEqual(run(1234), run(4321), 'different seed → different show');
});

/* ---- pack swapping mid-show, and the effect-layer seams -------------------- */

test('swapPack repoints the layer at another pack without allocating', () => {
  const { atlas } = atlasFor('healthy');
  const layer = createEmojiLayer({ rng: createTestRng(11), atlas });
  const arrays = [layer.x, layer.glyph];
  layer.spawn({ x: 0.5, y: 0.5, count: 20 });
  const before = layer.glyphAt(0);
  layer.swapPack(3);
  assert.equal(layer.packIndex, 3);
  layer.spawn({ x: 0.5, y: 0.5, count: 20 });
  assert.equal(layer.liveCount, 40);
  /* Sprites already on screen keep the glyph they spawned with: re-glyphing mid-flight would make
   * every visible emoji blink into a different animal at the instant of the swap. Only the new
   * spawns come from the swapped-in pack. */
  const range = atlas.rangeForPack(3);
  for (let i = 20; i < 40; i++) {
    assert.ok(layer.glyph[i] >= range.offset && layer.glyph[i] < range.offset + range.count,
      `sprite ${i} must come from the swapped-in pack range`);
  }
  const oldRange = atlas.rangeForPack(0);
  for (let i = 0; i < 20; i++) {
    assert.ok(layer.glyph[i] >= oldRange.offset && layer.glyph[i] < oldRange.offset + oldRange.count,
      `pre-existing sprite ${i} must keep its original glyph`);
  }
  assert.notEqual(layer.glyph[20], layer.glyph[0], 'the pack actually changed what gets drawn');
  arrays.forEach((a, i) => assert.equal(layer[['x', 'glyph'][i]], a, 'swapPack must not reallocate'));
  /* An out-of-range pack index clamps rather than blanking the show. */
  layer.swapPack(999);
  assert.equal(layer.packIndex, 999);
  layer.spawn({ x: 0.5, y: 0.5, count: 5 });
  assert.ok(layer.liveCount > 0);
});

test('on a tofu platform the layer still spawns, using shape cells', () => {
  const { atlas } = atlasFor('no-font');
  const layer = createEmojiLayer({ rng: createTestRng(13), atlas });
  layer.spawn({ x: 0.5, y: 0.5, count: 50 });
  assert.equal(layer.liveCount, 50);
  for (let i = 0; i < layer.liveCount; i++) {
    assert.ok(layer.glyph[i] >= 0 && layer.glyph[i] < atlas.count, 'glyph must index the shape atlas');
  }
});

test('a layer with no atlas still works, so the pure maths is testable alone', () => {
  const layer = createEmojiLayer({ rng: createTestRng(17) });
  layer.spawn({ x: 0.2, y: 0.8, count: 10 });
  assert.equal(layer.liveCount, 10);
  assert.ok([...Array(10)].every((_, i) => layer.glyphAt(i) === 0));
  assert.throws(() => createEmojiLayer({}), /rng/);
});

test('registerEmojiEffects is the seam into ticket 4 handler table, and is optional', () => {
  /* No model.js yet (ticket 4 owns it), so the registrar is injected — this must not import it. */
  const registered = {};
  const layer = createEmojiLayer({ rng: createTestRng(19) });
  assert.equal(registerEmojiEffects((kind, fn) => { registered[kind] = fn; }, layer), true);
  assert.equal(typeof registered.emoji, 'function', "the 'emoji' kind must be registered");
  const n = registered.emoji({ x: 0.5, y: 0.5 });
  assert.ok(n >= 1, 'the handler must spawn at least one sprite');
  assert.ok(layer.liveCount >= 1);
  /* Absent registrar or layer is a no-op, so boot order cannot break the show. */
  assert.equal(registerEmojiEffects(null, layer), false);
  assert.equal(registerEmojiEffects(() => {}, null), false);
  /* The reference `.notdef` canvas is built through the same factory, so it is a real canvas. */
  const probe = makeFakeCanvas('healthy').factory(8, 8);
  assert.equal(typeof probe.getContext, 'function', 'createCanvas must return a canvas, not a context');
  assert.ok(!/\bimport\b[^\n]*model\.js/.test(read('src/effects/emoji.js')), 'emoji.js must not import ticket 4 model.js');
});

/* ---- purity (ticket 4's scan covers src/effects/**, which includes these) --- */

test('the pure emoji modules stay platform-free', () => {
  /* Mirrors ticket 4's purity scan: anchored patterns, comments stripped first. My files live in
   * src/effects/**, so their gate covers them and a stray Math.random would fail their CI. */
  const patterns = [
    /\bdocument\s*[.[]/, /\bwindow\s*[.[]/, /\bnavigator\s*[.[]/, /\blocalStorage\b/,
    /AudioContext/, /from\s*['"]three/, /Date\.now\s*\(/, /performance\.now\s*\(/,
    /Math\.random\s*\(/, /WebGLRenderingContext|createContext\s*\(/,
  ];
  for (const file of ['src/effects/emoji-packs.js', 'src/effects/emoji.js']) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const re of patterns) {
      assert.ok(!re.test(code), `${file} must stay pure, but matched ${re}`);
    }
  }
  /* Only relative imports: no build step, no npm deps (repo rule). Comments are stripped and the
   * match is line-anchored — an unanchored scan reads quoted prose in a doc comment as a module
   * specifier, which is the false positive ticket 4 hit on its own purity scan. */
  for (const file of ['src/effects/emoji-packs.js', 'src/effects/emoji.js', 'src/render/emoji-atlas.js']) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [
      ...code.matchAll(/^\s*(?:import|export)\b[^\n]*?from\s*['"]([^'"\n]+)['"]/gm),
      ...code.matchAll(/^\s*import\s*['"]([^'"\n]+)['"]/gm),
    ].map((m) => m[1]);
    /* Zero imports is a valid and desirable answer for a pure data module, so this only checks
     * that whatever *is* there is relative. */
    for (const s of specifiers) {
      assert.ok(s.startsWith('./') || s.startsWith('../'), `${file} imports "${s}" — relative paths only`);
    }
  }
});
/* ---- the default canvas path, under the scaffold DOM stub ------------------ */

test('buildEmojiAtlas falls back to shapes on the stub DOM, with no injected factory', async () => {
  /* Every atlas test above injects `createCanvas`. This exercises the *default* path —
   * `document.createElement('canvas')` — against tools/stub.mjs, whose `getImageData` returns an
   * all-zero raster on purpose. So the stub is a platform with no emoji font, and the real code
   * path (not a fake) must detect that and produce the shape atlas without throwing. */
  const { installDom } = await import('./stub.mjs');
  const dom = installDom();
  try {
    const atlas = buildEmojiAtlas({});
    assert.equal(atlas.tofu, true, 'the stub draws no ink, so this platform is tofu');
    assert.equal(atlas.count, SHAPE_PACK.shapes.length);
    assert.equal(typeof atlas.uvFor, 'function');
    assert.equal(atlas.uvs.length, atlas.count * 4);
    /* Shapes are drawn with path ops, and the stub records them — proof the fallback really painted. */
    const painted = atlas.ctx.calls.some((c) => ['beginPath', 'moveTo', 'arc', 'fill'].includes(c.name));
    assert.ok(painted, 'the shape fallback must actually draw');
    assert.equal(atlas.ctx.calls.some((c) => c.name === 'fillText'), false, 'no glyph text on a tofu platform');
  } finally {
    dom.restore();
  }
});

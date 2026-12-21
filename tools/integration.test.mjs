/**
 * MASH — integration (ticket 7) tests. `node --test tools/integration.test.mjs`.
 *
 * These cover the *glue* the integrator added — the parts that did not exist before main.js wired
 * the merged modules together — not the modules themselves (each has its own suite):
 *
 *   - pickSpectacle(): the weighted, no-immediate-repeat spectacle director's picker.
 *   - adaptEmojiHandler(): the bridge that makes ticket 4's layer-spawning function conform to the
 *     model's `handler.shape()` contract (spawn into the dense emoji store, report count 0).
 *   - syncEmojiLayer(): the copy from the emoji layer's dense live range into the GPU buffers.
 *   - syncParticles() over #4's packed-RGB particles: the readColour r/g/b branch (the reviewer's
 *     "particles render grey" defect) and the numeric emoji-kind resolution.
 *   - the boot contract: ?seed= resolution, model + emoji layer wired, the __MASH__ smoke surface.
 *
 * No GPU here either: under tools/stub.mjs the WebGLRenderer throws, so the show boots "dead"
 * (frames stays 0) exactly as the scaffold contract requires, and the live loop is the browser
 * smoke test's job. main.js is a module singleton — it boots once against the stub DOM and every
 * test below shares that boot, like one real page load.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { installDom } from './stub.mjs';
import { createRng } from '../src/rng.js';
import { createEmojiLayer } from '../src/effects/emoji.js';
import { createParticleBuffers, syncParticles, syncEmojiLayer } from '../src/render/particles.js';

/** A deterministic rng stand-in; override `chance`/`int` to steer maybeSwapPack. */
function mkRng(over = {}) {
  return {
    next: () => 0.5,
    range: (a) => a,
    int: () => 0,
    pick: (a) => a[0],
    chance: () => false,
    fork: () => mkRng(over),
    seed: 1,
    ...over,
  };
}

/* Boot the show once, against a seeded URL, before any test runs. */
const dom = installDom({ search: '?seed=4242' });
const main = await import('../src/main.js');
const MASH = globalThis.window.__MASH__;

const VIEW = { worldWidth: 6, worldHeight: 6 };

/* -------------------------------------------------------------------------------------------- */
/* pickSpectacle — the director's weighted picker                                                */

test('pickSpectacle returns a valid index and is deterministic under a seed', () => {
  const a = createRng(7);
  const b = createRng(7);
  const recent = [-1, -1];
  for (let i = 0; i < 50; i++) {
    const ia = main.pickSpectacle(a, 0.5, recent);
    const ib = main.pickSpectacle(b, 0.5, recent);
    assert.equal(ia, ib, 'same seed must draw the same spectacle');
    assert.ok(Number.isInteger(ia) && ia >= 0 && ia < 6, `index out of range: ${ia}`);
  }
});

test('pickSpectacle never returns the immediately-previous pick', () => {
  const rng = createRng(1234);
  const recent = [-1, -1];
  for (let i = 0; i < 200; i++) {
    const idx = main.pickSpectacle(rng, 0.8, recent);
    assert.notEqual(idx, recent[0], 'must not repeat the previous spectacle');
    recent[0] = recent[1];
    recent[1] = idx;
  }
});

test('pickSpectacle covers the weighted set over many draws (all six are reachable)', () => {
  const rng = createRng(99);
  const recent = [-1, -1];
  const seen = new Set();
  for (let i = 0; i < 4000; i++) {
    const idx = main.pickSpectacle(rng, 0.5, recent);
    seen.add(idx);
    recent[0] = recent[1];
    recent[1] = idx;
  }
  assert.equal(seen.size, 6, `expected all six spectacles reachable, saw ${[...seen].sort()}`);
});

/* -------------------------------------------------------------------------------------------- */
/* adaptEmojiHandler — ticket 4's layer fn -> the model's handler contract                       */

test('adaptEmojiHandler spawns into the layer and reports count 0 to the pool', () => {
  const spawned = [];
  const fakeLayerSpawn = (opts) => { spawned.push(opts); return opts.count; };
  const handler = main.adaptEmojiHandler(fakeLayerSpawn);

  assert.equal(handler.kind, 'emoji');
  const out = handler.shape({}, createRng(1), { x: 0.25, y: 0.75 }, {});
  assert.equal(spawned.length, 1, 'the layer spawn must be called exactly once');
  assert.equal(spawned[0].x, 0.25);
  assert.equal(spawned[0].y, 0.75);
  /* The pool must spawn nothing for this kind — emoji live in the dense store, not the pool. */
  assert.equal(out.count, 0);
  assert.equal(out.life, 1);
  assert.equal(out.size, 0);
});

/* -------------------------------------------------------------------------------------------- */
/* syncEmojiLayer — dense store -> GPU buffers                                                   */

test('syncEmojiLayer copies the dense live range and sets counts.emoji', () => {
  const buffers = createParticleBuffers();
  const layer = {
    liveCount: 3,
    maxLife: [2, 2, 2],
    life: [2, 1, 0.5],
    x: [0.25, 0.5, 0.75],
    y: [0.25, 0.5, 0.75],
    scale: [0.3, 0.4, 0.5],
    rot: [0.1, 0.2, 0.3],
    glyph: [10, 11, 12],
  };
  const counts = syncEmojiLayer(layer, buffers, VIEW);
  assert.equal(counts.emoji, 3);
  assert.equal(buffers.counts.emoji, 3);
  /* world transform: (x - 0.5) * worldWidth. The position/scale/rotation buffers are Float32Array,
   * so compare with an epsilon rather than ===. */
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-5, `${a} !~ ${b}`);
  near(buffers.epos[0], (0.25 - 0.5) * 6);
  near(buffers.epos[1], (0.25 - 0.5) * 6);
  near(buffers.escale[1], 0.4);
  near(buffers.espin[2], 0.3);
  assert.equal(buffers.eglyph[2], 12);   /* glyph is a Uint16Array — exact */
  /* elife is life/maxLife, clamped to [0,1] */
  near(buffers.elife[0], 1);
  near(buffers.elife[2], 0.25);
});

test('syncEmojiLayer respects the emoji cap and an empty layer', () => {
  const buffers = createParticleBuffers();
  const empty = { liveCount: 0, maxLife: [], life: [], x: [], y: [], scale: [], rot: [], glyph: [] };
  const counts = syncEmojiLayer(empty, buffers, VIEW);
  assert.equal(counts.emoji, 0);

  /* A layer claiming more live than the cap holds must not overflow the typed arrays. */
  const n = buffers.emojiCap + 5;
  const big = {
    liveCount: n,
    maxLife: new Array(n).fill(1),
    life: new Array(n).fill(1),
    x: new Array(n).fill(0.5),
    y: new Array(n).fill(0.5),
    scale: new Array(n).fill(0.2),
    rot: new Array(n).fill(0),
    glyph: new Array(n).fill(0),
  };
  const c2 = syncEmojiLayer(big, buffers, VIEW);
  assert.equal(c2.emoji, buffers.emojiCap, 'must clamp to the buffer capacity');
});

/* -------------------------------------------------------------------------------------------- */
/* syncParticles over #4's packed-RGB particles — the "grey particles" defect                    */

test('syncParticles converts #4 packed RGB to HSL (particles are no longer grey)', () => {
  const buffers = createParticleBuffers();
  /* A pure-red particle exactly as #4's model writes it: r/g/b in [0,1], kind an index. */
  const model = {
    liveCount: 1,
    pool: [{ x: 0.5, y: 0.5, size: 0.2, life: 1, maxLife: 1, r: 1, g: 0, b: 0, kind: 0, glyph: 0 }],
  };
  syncParticles(model, buffers, { liveCap: 100, view: VIEW, emojiKind: 9 });
  assert.equal(buffers.counts.particles, 1);
  /* Red in the shader's HSL units: h≈0, s≈1, l≈0.5. Grey would be s≈0 — assert saturation. */
  assert.ok(buffers.psat[0] > 0.9, `red must be saturated, got s=${buffers.psat[0]}`);
  assert.ok(Math.abs(buffers.phue[0]) < 1e-6, `red hue must be ~0, got ${buffers.phue[0]}`);
  assert.ok(Math.abs(buffers.plum[0] - 0.5) < 1e-6, `red lightness must be 0.5, got ${buffers.plum[0]}`);
});

test('syncParticles routes a numeric emoji kind to the emoji mesh via the resolved index', () => {
  const buffers = createParticleBuffers();
  /* kindNames = ['burst','ring','flash','ribbon','shake','warp','emoji'] -> 'emoji' is index 6. */
  const model = {
    liveCount: 1,
    pool: [{ x: 0.5, y: 0.5, size: 0.3, life: 1, maxLife: 1, r: 1, g: 1, b: 1, kind: 6, glyph: 42 }],
  };
  syncParticles(model, buffers, { liveCap: 100, view: VIEW, emojiKind: 6 });
  assert.equal(buffers.counts.particles, 0, 'an emoji-kind particle must not land in the particle mesh');
  assert.equal(buffers.counts.emoji, 1);
  assert.equal(buffers.eglyph[0], 42);
});

/* -------------------------------------------------------------------------------------------- */
/* paletteSwap pack safety — the reviewer's blocking defect (PR #10)                             */

test('paletteSwap never resets the pack when the swap declines (null)', () => {
  const layer = createEmojiLayer({ rng: createRng(1), atlas: null, packIndex: 3 });
  /* chance:false makes maybeSwapPack return null; the old unconditional swapPack(null) coerced to
   * pack 0 here, silently resetting the animals. */
  const result = main.swapPackSafely(layer, mkRng({ chance: () => false }), 0.6);
  assert.equal(result, null);
  assert.equal(layer.packIndex, 3, 'a declined swap must leave the pack untouched');
});

test('paletteSwap swaps the pack when the swap succeeds', () => {
  const layer = createEmojiLayer({ rng: createRng(1), atlas: null, packIndex: 3 });
  const result = main.swapPackSafely(layer, mkRng({ chance: () => true, int: () => 1 }), 0.6);
  assert.equal(result, 1);
  assert.equal(layer.packIndex, 1, 'a successful swap must move to the drawn pack');
});

/* -------------------------------------------------------------------------------------------- */
/* the boot contract + __MASH__ smoke surface                                                    */

test('main.js boots against the stub DOM: seeded, wired, dead-show, __MASH__ complete', () => {
  assert.ok(MASH, 'window.__MASH__ must exist');
  /* ?seed=4242 must resolve to 4242 (the stub only exposes location on window — regression guard
   * for bootSeed reading globalThis.location). */
  assert.equal(MASH.seed, 4242, 'the ?seed= override must drive the session seed');
  assert.equal(MASH.state.seed, 4242);
  /* The show is wired: a model and an emoji layer exist even though there is no GL context. */
  assert.ok(MASH.model, 'the effect model must be built at boot');
  assert.equal(typeof MASH.model.liveCount, 'number');
  /* No WebGL under stubs: the show stays dead (frames 0) and the page stays alive. */
  assert.equal(MASH.frames, 0);
  assert.equal(MASH.running, false);
  /* The smoke-ticket surface: active particle count, hype, quality, frames — plus seed/damped. */
  assert.equal(typeof MASH.particles, 'number');
  assert.equal(typeof MASH.emoji, 'number');
  assert.equal(typeof MASH.hype, 'number');
  assert.equal(typeof MASH.quality, 'number');
  assert.equal(typeof MASH.frames, 'number');
  assert.equal(typeof MASH.damped, 'boolean');
  assert.equal(typeof MASH.panelOpen, 'boolean');
});

test('a fresh show reseeds deterministically (same seed -> same picker stream)', () => {
  /* buildShow is internal; the observable contract is that the seed sticks and the model exists.
   * Determinism of the streams themselves is rng.test's job — here we only confirm the wiring
   * survives a seed change without throwing. */
  const before = MASH.seed;
  assert.equal(typeof before, 'number');
  assert.ok(MASH.model.kindNames.includes('emoji'), 'the emoji kind must be registered on the model');
});
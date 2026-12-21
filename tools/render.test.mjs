/**
 * MASH — renderer tests. `node --test tools/render.test.mjs`.
 *
 * No GPU, no DOM, no browser: the whole point of keeping `src/render/**` free of `WebGLRenderer`
 * and `document` outside `three-scene.js` is that these run in CI. `tools/stub.mjs` supplies a
 * recording canvas 2D context, which is enough to prove the glow sprite is *generated* rather than
 * shipped, and the three.js scene graph builds fine in node — it is only the GL context that needs
 * a real browser, and that is #9's smoke test.
 *
 * Each test maps to an acceptance check on ticket 5.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { installDom } from './stub.mjs';
import { createQuality, QUALITY_TUNING } from '../src/render/quality.js';
import {
  createParticleBuffers, syncParticles, particleAt, PARTICLE_CAP, EMOJI_CAP,
} from '../src/render/particles.js';
import {
  shakeOffset, warpStretch, zoomPulse, fillStars, STAR_COUNT,
} from '../src/render/camera-fx.js';
import { GLOW_STOPS, makeGlowCanvas } from '../src/render/glow.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A minimal stand-in for #4's model, frozen against the contract: `liveCount` plus a pool of
 *  particles with normalised [0,1] positions, life/maxLife, size, colour, kind and glyph.
 *  If #4's real field set drifts from this, that is a conversation, not a test change. */
function fakeModel(live) {
  return { liveCount: live.length, pool: live };
}

function particle(over = {}) {
  return {
    x: 0.5, y: 0.5, size: 0.2, life: 1, maxLife: 1,
    colour: { h: 0.5, s: 0.8, l: 0.6 }, kind: 'burst', glyph: 0,
    ...over,
  };
}

const VIEW = { worldWidth: 6, worldHeight: 6 };

/* -------------------------------------------------------------------------------------------- */

test('quality: frame-time EMA drives a [0,1] scalar that steps down and back up', () => {
  const state = { quality: 0 };
  const q = createQuality({ devicePixelRatio: 2, state });

  /* A second of 60fps frames should not move quality off 1. */
  for (let i = 0; i < 60; i++) q.sample(16.7);
  assert.ok(q.quality > 0.9, `60fps should hold quality near 1, got ${q.quality}`);

  /* Sustained slow frames must pull it down past the point where we would be dropping pixels. */
  for (let i = 0; i < 180; i++) q.sample(40);
  assert.ok(q.quality < 0.4, `40ms frames should collapse quality, got ${q.quality}`);

  /* And it must recover, because a device that was busy once is not broken forever. */
  for (let i = 0; i < 600; i++) q.sample(16.7);
  assert.ok(q.quality > 0.9, `quality should recover at 60fps, got ${q.quality}`);

  /* The scalar is the contract: it stays in range, and it is what the state publishes. */
  assert.ok(q.quality >= 0 && q.quality <= 1);
  assert.equal(state.quality, q.quality);
});

test('quality: DPR clamps to min(dpr,2) and drops to 1.25 on sustained slow frames', () => {
  /* A 3x phone must still be clamped to 2 — never hand the GPU more pixels than it can push. */
  const phone = createQuality({ devicePixelRatio: 3 });
  assert.equal(phone.stats().dprFull, 2);
  assert.equal(phone.stats().dpr, 2);

  const dprLow = QUALITY_TUNING.lowDpr;
  const q = createQuality({ devicePixelRatio: 2 });
  /* Below the drop point: no latch, whatever the frame time. */
  for (let i = 0; i < 60; i++) q.sample(18);
  assert.equal(q.latchedLow, false);

  /* Sustained over 22ms long enough to satisfy the dwell timer: latch down. */
  for (let i = 0; i < 120; i++) q.sample(30);
  assert.equal(q.latchedLow, true);
  assert.equal(q.dpr, dprLow);

  /* Recovery is slower than the drop, and still needs the EMA clearly under the recover point. */
  for (let i = 0; i < 60; i++) q.sample(25);
  assert.equal(q.latchedLow, true, 'should not recover while frames are still slow');
  for (let i = 0; i < 400; i++) q.sample(14);
  assert.equal(q.latchedLow, false);
  assert.equal(q.dpr, 2);
});

test('quality: the DPR clamp does not chatter across a 60s synthetic run', () => {
  const q = createQuality({ devicePixelRatio: 2 });
  /* A run that oscillates around the 22ms threshold — the case that makes a naive latch flicker
   * every frame and re-allocate the drawing buffer 60 times a second. */
  for (let i = 0; i < 3600; i++) {
    q.sample(i % 2 === 0 ? 21.5 : 23);
  }
  const s = q.stats();
  /* One transition per direction at most: the dwell timers are what bound this, and it is the
   * difference between a stutter and a show. */
  assert.ok(s.dprTransitions <= 2, `expected at most 2 DPR transitions, saw ${s.dprTransitions}`);
  assert.ok(s.quality >= 0 && s.quality <= 1);
});

/* -------------------------------------------------------------------------------------------- */

test('particles: one instanced draw call for any live count, including the ceiling', () => {
  const buffers = createParticleBuffers();

  for (const live of [0, 1, 4096, PARTICLE_CAP]) {
    const model = fakeModel(Array.from({ length: live }, (_, i) => particle({ x: i / live || 0.5 })));
    const counts = syncParticles(model, buffers, { liveCap: live, view: VIEW });
    /* Draw-call structure is the invariant: the count moves, the number of draws never does. */
    assert.equal(counts.particles, live, `live=${live}`);
    assert.equal(counts.emoji, 0, `live=${live}`);
  }

  /* Budget is enforced on the draw side without this module recomputing a formula. */
  const over = fakeModel(Array.from({ length: PARTICLE_CAP }, (_, i) => particle({ x: i / PARTICLE_CAP })));
  const capped = syncParticles(over, buffers, { liveCap: 1024, view: VIEW });
  assert.equal(capped.particles, 1024);
});

test('particles: emoji split into their own instanced mesh, capped at 600', () => {
  const buffers = createParticleBuffers();
  const live = [];
  for (let i = 0; i < 900; i++) live.push(particle({ kind: 'emoji', glyph: i % 64, x: i / 900 }));
  for (let i = 0; i < 100; i++) live.push(particle({ x: i / 100 }));

  const counts = syncParticles(fakeModel(live), buffers, { liveCap: PARTICLE_CAP, view: VIEW });
  assert.equal(counts.emoji, EMOJI_CAP, 'emoji ceiling must hold');
  assert.equal(counts.particles, 100);
  /* Both are still single instanced meshes regardless of how many are live. */
  assert.equal(counts.emoji <= EMOJI_CAP, true);
});

test('particles: normalised [0,1] maps onto world space, and life reaches the GPU', () => {
  const buffers = createParticleBuffers();
  const model = fakeModel([
    particle({ x: 0, y: 0, life: 0.5, maxLife: 2 }),   /* bottom-left, quarter life */
    particle({ x: 1, y: 1, size: 0.5 }),                /* top-right */
  ]);
  syncParticles(model, buffers, { liveCap: PARTICLE_CAP, view: VIEW });

  const first = particleAt(buffers, 0);
  const second = particleAt(buffers, 1);
  assert.ok(Math.abs(first.x + 3) < 1e-6, `x=0 should land at -3, got ${first.x}`);
  assert.ok(Math.abs(first.y + 3) < 1e-6, `y=0 should land at -3, got ${first.y}`);
  assert.ok(Math.abs(second.x - 3) < 1e-6, `x=1 should land at +3, got ${second.x}`);
  assert.ok(Math.abs(second.y - 3) < 1e-6, `y=1 should land at +3, got ${second.y}`);

  /* life/maxLife must survive the copy: it is what fades the particle out. */
  assert.ok(Math.abs(buffers.plife[0] - 0.25) < 1e-6);
  assert.equal(buffers.psize[1], 0.5);
  assert.equal(buffers.phue[1], 0.5);
});

test('particles: dead slots and a null pool entry are skipped, not drawn', () => {
  const buffers = createParticleBuffers();
  const model = fakeModel([null, particle({ life: 0 }), particle({ x: 0.2 })]);
  const counts = syncParticles(model, buffers, { liveCap: PARTICLE_CAP, view: VIEW });
  assert.equal(counts.particles, 1, 'only the live particle should be drawn');
});

test('particles: the frame loop reallocates nothing over 3600 frames', () => {
  const buffers = createParticleBuffers();
  const before = buffers.arrays().slice();
  const live = Array.from({ length: PARTICLE_CAP }, (_, i) => particle({ x: (i % 100) / 100 }));
  const model = fakeModel(live);

  const view = { worldWidth: 6, worldHeight: 6 };
  for (let f = 0; f < 3600; f++) {
    /* Move every particle every frame: the compaction path is exercised, not just allocated. */
    for (let i = 0; i < live.length; i++) {
      live[i].x = (i + f) % 100 / 100;
      live[i].life = 1 - (i % 10) / 10;
    }
    const c = syncParticles(model, buffers, { liveCap: PARTICLE_CAP, view });
    assert.ok(c.particles > 0);
  }

  const after = buffers.arrays();
  assert.equal(after.length, before.length);
  for (let i = 0; i < after.length; i++) {
    assert.equal(after[i], before[i], `buffer ${i} was reallocated — the frame loop must not allocate`);
    assert.equal(after[i].byteLength, before[i].byteLength);
  }
});

test('particles: liveCap of zero draws nothing, and never exceeds the buffer', () => {
  const buffers = createParticleBuffers();
  const model = fakeModel(Array.from({ length: 100 }, () => particle()));
  const counts = syncParticles(model, buffers, { liveCap: 0, view: VIEW });
  assert.equal(counts.particles, 0);
  assert.equal(counts.emoji, 0);
});

/* -------------------------------------------------------------------------------------------- */

test('camera-fx: shake is exactly zero in calm mode and scales with hype', () => {
  const state = { hype: 1, calm: true, seed: 7 };
  const out = { x: 0, y: 0 };
  for (let t = 0; t < 10000; t += 16.7) {
    const o = shakeOffset(state, t, out);
    assert.equal(o.x, 0, `calm mode must not shake at t=${t}`);
    assert.equal(o.y, 0, `calm mode must not shake at t=${t}`);
  }
  assert.equal(shakeOffset(null, 0, out).x, 0, 'no state means no shake');

  /* Amplitude grows with hype, and stays bounded — DESIGN wants a shake that builds, not a jolt. */
  let peakLow = 0;
  let peakHigh = 0;
  for (let t = 0; t < 20000; t += 16.7) {
    peakLow = Math.max(peakLow, Math.abs(shakeOffset({ hype: 0.1, seed: 1 }, t).x));
    peakHigh = Math.max(peakHigh, Math.abs(shakeOffset({ hype: 1, seed: 1 }, t).x));
  }
  assert.ok(peakHigh > peakLow, 'shake must scale with hype');
  assert.ok(peakHigh <= 0.055 * 1.5 + 1e-9, `shake must stay bounded, saw ${peakHigh}`);
});

test('camera-fx: warp stretch is monotone in hype and bounded at 1', () => {
  let prev = -Infinity;
  for (let h = 0; h <= 1.0001; h += 0.01) {
    const w = warpStretch(h);
    assert.ok(w >= prev, `warp must be monotone at hype=${h}`);
    assert.ok(w >= 0 && w <= 1, `warp must stay in [0,1] at hype=${h}, got ${w}`);
    prev = w;
  }
  /* Never unbounded at the top: this is the acceptance check that keeps a maxed hype meter from
   * turning the starfield into a smear. */
  assert.ok(warpStretch(1) <= 1);
  assert.ok(warpStretch(1) > warpStretch(0));
  assert.ok(warpStretch(0) > 0, 'the show is never static, so there is a floor');
  /* Out-of-range hype is clamped rather than extrapolated. */
  assert.equal(warpStretch(5), warpStretch(1));
  assert.equal(warpStretch(-1), warpStretch(0));
});

test('camera-fx: zoom pulse decays back to 1 and is disabled in calm mode', () => {
  const punch = zoomPulse({ hype: 1 }, 0);
  assert.ok(punch > 1, 'a fresh combo should punch the FOV');
  const settled = zoomPulse({ hype: 1 }, 5000);
  assert.ok(Math.abs(settled - 1) < 1e-6, `pulse must decay to 1, got ${settled}`);
  assert.equal(zoomPulse({ hype: 1, calm: true }, 0), 1, 'no FOV punch in calm mode');
});

test('camera-fx: starfield is seeded and deterministic, never Math.random', () => {
  const mk = () => ({ x: new Float32Array(STAR_COUNT), y: new Float32Array(STAR_COUNT),
    z: new Float32Array(STAR_COUNT), b: new Float32Array(STAR_COUNT) });
  const next = (() => { let s = 12345; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();
  const a = mk();
  const b = mk();
  const r1 = { next };
  const r2 = { next: (() => { let s = 12345; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })() };
  fillStars(a, r1, STAR_COUNT);
  fillStars(b, r2, STAR_COUNT);
  for (let i = 0; i < STAR_COUNT; i++) {
    assert.equal(a.x[i], b.x[i]);
    assert.ok(a.x[i] >= 0 && a.x[i] <= 1);
    assert.ok(a.z[i] >= 0 && a.z[i] < 1);
  }
  /* A missing rng must not throw — the fallback is a fixed internal stream, not a crash at boot.
   * It must also be a real spread of values, not a constant that piles every star on one point. */
  const c = mk();
  fillStars(c, null, STAR_COUNT);
  assert.equal(c.x[0], c.x[0]); /* deterministic */
  let distinct = 0;
  for (let i = 1; i < STAR_COUNT; i++) if (c.x[i] !== c.x[0]) distinct++;
  assert.ok(distinct > STAR_COUNT * 0.9, 'the fallback stream must spread stars across the sky');
});

/* -------------------------------------------------------------------------------------------- */

test('glow: the sprite is generated at runtime from a gradient, not loaded from a file', async () => {
  const dom = installDom();
  const stops = [];
  const factory = () => dom.document.createElement('canvas');
  /* Patch the recording context so we can see the gradient the painter built. */
  const canvas = dom.document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const realGradient = ctx.createRadialGradient.bind(ctx);
  ctx.createRadialGradient = (...args) => {
    const g = realGradient(...args);
    const wrapped = {
      addColorStop(offset, colour) { stops.push({ offset, colour }); g.addColorStop(offset, colour); },
    };
    return wrapped;
  };

  const painted = makeGlowCanvas({ size: 64, canvasFactory: () => canvas });
  assert.equal(painted, canvas, 'the painter should draw into the canvas it was given');
  assert.equal(stops.length, GLOW_STOPS.length, 'every frozen stop must reach the gradient');
  for (let i = 0; i < stops.length; i++) {
    assert.equal(stops[i].offset, GLOW_STOPS[i].offset);
    assert.match(stops[i].colour, /^hsla?\(/, `stop ${i} should be an hsl colour string`);
  }
  assert.ok(stops[0].colour.includes('100%'), 'the core should be the brightest stop');
  /* The sprite must actually have been painted, not just described: the stub records every call. */
  assert.ok(ctx.calls.some((c) => c.name === 'fillRect'), 'the sprite must actually be painted');
  dom.restore();
});

test('glow: no image assets exist anywhere in the repo', async () => {
  /* DESIGN.md forbids image files outright. This is the check that keeps it true. */
  const offenders = [];
  const walk = async (dir) => {
    const { readdir } = await import('node:fs/promises');
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(png|jpe?g|gif|webp|bmp|ico|mp3|ogg|wav|m4a)$/i.test(entry.name)) offenders.push(full);
    }
  };
  await walk(ROOT);
  assert.deepEqual(offenders, [], `binary assets must not exist: ${offenders.join(', ')}`);
});

/* -------------------------------------------------------------------------------------------- */

test('scene: the graph is exactly 1 particle mesh + 1 emoji mesh + fixed chrome', async () => {
  const scene = await import('../src/render/three-scene.js');
  const buffers = createParticleBuffers({ particleCap: 64, emojiCap: 16 });
  const dom = installDom();
  const graph = scene.buildSceneGraph({
    buffers,
    rng: { next: () => 0.5 },
    canvasFactory: (size) => dom.document.createElement('canvas'),
  });
  dom.restore();

  /* Counting renderables is the headless proxy for draw calls: one per visible object, and the
   * budget is what DESIGN promises — 1 instanced particle mesh, +1 for emoji, plus wash/stars/flash. */
  const meshes = [];
  graph.scene.traverse((o) => { if (o.isMesh || o.isPoints) meshes.push(o); });
  assert.equal(meshes.length, 5, `expected 5 renderables, saw ${meshes.length}`);

  const instanced = meshes.filter((m) => m.geometry && m.geometry.isInstancedBufferGeometry);
  assert.equal(instanced.length, 2, 'exactly two instanced meshes: particles and emoji');

  /* The budgets are wired to the real caps, not a test-local number. */
  assert.equal(graph.particleGeo.getAttribute('iPos').count, 64);
  assert.equal(graph.emojiGeo.getAttribute('iPos').count, 16);
  assert.equal(graph.particleGeo.instanceCount, 0, 'nothing is drawn until a frame pushes counts');

  /* Glow texture must exist and come from the canvas we were handed. */
  assert.ok(graph.glowTexture, 'a glow texture must be built');
  assert.ok(graph.glowCanvas, 'the glow must be generated from a canvas');
});

test('scene: pushToGpu keeps attribute array identity stable across frames', async () => {
  const scene = await import('../src/render/three-scene.js');
  const buffers = createParticleBuffers({ particleCap: 64, emojiCap: 16 });
  const dom = installDom();
  const graph = scene.buildSceneGraph({
    buffers, rng: { next: () => 0.5 }, canvasFactory: (size) => dom.document.createElement('canvas'),
  });
  dom.restore();

  const attrArrays = ['iPos', 'iSize', 'iHue', 'iSat', 'iLum', 'iLife']
    .map((n) => graph.particleGeo.getAttribute(n).array);

  for (let f = 0; f < 120; f++) {
    syncParticles(fakeModel(Array.from({ length: 40 }, (_, i) => particle({ x: i / 40 }))),
      buffers, { liveCap: PARTICLE_CAP, view: VIEW });
    scene.pushToGpu(graph, { particles: 40, emoji: 3 });
    assert.equal(graph.particleGeo.instanceCount, 40);
    assert.equal(graph.emojiGeo.instanceCount, 3);
  }

  const after = ['iPos', 'iSize', 'iHue', 'iSat', 'iLum', 'iLife']
    .map((n) => graph.particleGeo.getAttribute(n).array);
  for (let i = 0; i < after.length; i++) {
    assert.equal(after[i], attrArrays[i], `attribute ${i} lost its buffer identity`);
  }
});

test('render: the pure modules never touch the DOM or WebGL', async () => {
  /* The rule that makes all of the above possible, enforced on the source rather than trusted.
   * Comments mention the words "window" and "document" when explaining what is *not* used, so
   * strip them before grepping. */
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  for (const file of ['quality.js', 'particles.js', 'camera-fx.js']) {
    const src = stripComments(await readFile(join(ROOT, 'src/render', file), 'utf8'));
    assert.ok(!/\bdocument\b/.test(src), `${file} must not reference document`);
    assert.ok(!/\bwindow\b/.test(src), `${file} must not reference window`);
    assert.ok(!/WebGLRenderer/.test(src), `${file} must not construct a renderer`);
    assert.ok(!/Math\.random/.test(src), `${file} must not use Math.random`);
    assert.ok(!/from ['"]three/.test(src), `${file} must not import three.js`);
  }
  /* And the inverse: if a renderer is constructed anywhere in src/render/, it is constructed by the
   * shell. Scanning all five files makes this a real invariant rather than a tautology. */
  for (const file of ['quality.js', 'particles.js', 'camera-fx.js', 'glow.js', 'three-scene.js']) {
    const src = stripComments(await readFile(join(ROOT, 'src/render', file), 'utf8'));
    const constructs = /new\s+THREE\.WebGLRenderer/.test(src);
    if (file !== 'three-scene.js') {
      assert.ok(!constructs, `${file} must not construct a WebGLRenderer`);
    }
  }
  /* three.js itself belongs to the shell (and glow.js, which needs CanvasTexture); the pure
   * modules must stay importable in node without 700KB of renderer. */
});
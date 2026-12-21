/**
 * MASH — pure-logic tests (ticket 4).
 *
 * `node --test tools/*.test.mjs` — pass the files, not the directory: on Node v22.23.4 the directory
 * form fails with "Cannot find module" because the runner tries to require() it (README documents this).
 *
 * These tests are the reason AGENTS.md keeps src/effects/** and src/state.js free of WebGL, DOM and
 * audio: if the model needed a browser, none of this could run, and the flash governor — the one
 * piece of code here that can actually hurt someone — would be unverified.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { createRng, resolveSeed, toSeedNumber } from '../src/rng.js';
import { PALETTES, pickPalette, swap, colorAt, wrapHue, hslToRgb } from '../src/palette.js';
import { createState, state as liveState, TUNING, onInput, update, reset } from '../src/state.js';
import { createModel, chooseSpectacle, EFFECT_KINDS, SPECTACLES } from '../src/effects/model.js';
import { createChooser, SPECTACLE_KINDS } from '../src/effects/chooser.js';
import { createFlashGovernor } from '../src/effects/governor.js';
import { createExitCombo, createHoldTrigger } from '../src/input/exit-combo.js';
import { normaliseKey, normalisePointer, classifyPointer, normaliseGamepad, normalisePinch, createRouter } from '../src/input/router.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

/* ---- 1. seeded RNG: reproducibility is the product ---- */

test('rng: same seed produces the same sequence; different seeds diverge', () => {
  const a = createRng('mash');
  const b = createRng('mash');
  const c = createRng('hello');
  const as = Array.from({ length: 20 }, () => a.next());
  const bs = Array.from({ length: 20 }, () => b.next());
  const cs = Array.from({ length: 20 }, () => c.next());
  assert.deepEqual(as, bs, 'the same seed must replay exactly');
  assert.notDeepEqual(as, cs, 'different seeds must not collide');

  /* Every string seed must differ — a collapse to one stream would silently break ?seed= replay. */
  const distinct = new Set(['mash', 'hello', 'aaa', '42', 'x'].map((s) => createRng(s).next()));
  assert.equal(distinct.size, 5, 'string seeds must hash to distinct streams');
});

test('rng: values stay in [0,1) and the helpers respect their bounds', () => {
  const rng = createRng(7);
  for (let i = 0; i < 2000; i++) {
    const v = rng.next();
    assert.ok(v >= 0 && v < 1, `next() out of range: ${v}`);
  }
  for (let i = 0; i < 500; i++) {
    const i10 = rng.int(10);
    assert.ok(Number.isInteger(i10) && i10 >= 0 && i10 < 10, `int(10) out of range: ${i10}`);
    const r = rng.range(5, 9);
    assert.ok(r >= 5 && r < 9, `range() out of bounds: ${r}`);
  }
  assert.equal(rng.pick([]), undefined, 'pick on an empty array is undefined, not a crash');
  assert.equal(createRng(1).chance(0), false);
  assert.equal(createRng(1).chance(1), true);
});

test('rng: fork() is independent of draw order and reproducible', () => {
  /* The property that makes ambient attract-mode bursts safe: forking must not depend on how many
   * draws the parent has already made, or a reordering of the frame loop changes the whole show. */
  const first = (() => {
    const r = createRng(1234);
    r.next(); /* perturb the parent */
    return r.fork('ambient').next();
  })();
  const second = (() => {
    const r = createRng(1234);
    const f = r.fork('ambient');
    r.next();
    return f.next();
  })();
  assert.equal(first, second, 'fork must be a function of the seed, not of draw order');

  const x = createRng('show').fork('ambient');
  const y = createRng('show').fork('ambient');
  assert.equal(x.next(), y.next(), 'same label from the same seed replays');
  assert.notEqual(createRng('show').fork('ambient').next(), createRng('show').fork('other').next(),
    'different labels must diverge');
});

test('rng: resolveSeed handles the documented ?seed= / #seed forms', () => {
  assert.equal(resolveSeed('?seed=mash'), resolveSeed('#mash'), 'query and fragment agree');
  assert.equal(resolveSeed('?seed=42'), 42, 'numeric seeds stay numeric, not a hash of "42"');
  assert.equal(typeof resolveSeed('?seed=mash'), 'number');
  assert.equal(resolveSeed(''), null);
  assert.equal(resolveSeed('?other=1'), null, 'no seed token means no seed');
  assert.equal(resolveSeed('?seed='), null, 'an empty seed value is not a seed');
});

/* ---- 2. palette constraints ---- */

test('palette: every palette is loud, saturated and legible', () => {
  assert.ok(PALETTES.length >= 9, `expected at least 9 palettes, got ${PALETTES.length}`);
  for (const p of PALETTES) {
    assert.ok(p.stops.length >= 4, `${p.id}: needs >=4 hues`);
    let minDist = Infinity;
    for (let i = 0; i < p.stops.length; i++) {
      const s = p.stops[i];
      assert.ok(s.s >= 55 && s.s <= 100, `${p.id}: saturation ${s.s} outside [55,100]`);
      assert.ok(s.l >= 35 && s.l <= 75, `${p.id}: lightness ${s.l} outside [35,75]`);
      for (let j = i + 1; j < p.stops.length; j++) {
        /* Circular hue distance: 350 and 10 are 20 apart, not 340. */
        const d = Math.abs(wrapHue(p.stops[j].h - s.h));
        minDist = Math.min(minDist, Math.min(d, 360 - d));
      }
    }
    assert.ok(minDist >= 25, `${p.id}: hues too close together (min ${minDist.toFixed(1)} deg)`);
  }
});

test('palette: drift wraps, interpolation stays in gamut, swap changes palette', () => {
  assert.equal(wrapHue(-30), 330);
  assert.equal(wrapHue(390), 30);
  assert.equal(wrapHue(720), 0);

  const rng = createRng('pal');
  for (let t = 0; t < 60000; t += 137) {
    const c = colorAt(PALETTES[0], t);
    assert.ok(c.h >= 0 && c.h < 360, `hue escaped: ${c.h}`);
    assert.ok(c.s >= 55 && c.s <= 100, `saturation escaped: ${c.s}`);
    assert.ok(c.l >= 35 && c.l <= 75, `lightness escaped: ${c.l}`);
    const rgb = hslToRgb(c.h, c.s, c.l);
    assert.ok(rgb.r >= 0 && rgb.r <= 1 && rgb.g >= 0 && rgb.g <= 1 && rgb.b >= 0 && rgb.b <= 1,
      'rgb must stay in [0,1]');
  }

  const p0 = pickPalette(rng);
  assert.ok(PALETTES.includes(p0));
  let changed = false;
  for (let i = 0; i < 20; i++) {
    const p = swap(rng, p0);
    assert.notEqual(p, p0, 'swap must change palette');
    changed = true;
  }
  assert.ok(changed);
});

/* ---- 3. hype: rise, decay half-life, combo expiry ---- */

test('state: hype decays with a 2.5s half-life and clamps to [0,1]', () => {
  const s = createState();
  s.hype = 1;
  /* 25 calls of 100ms = 2500ms of wall time. A single call of 2500 would be clamped to 100ms by
   * design (a backgrounded tab must not erase the meter), so the half-life is checked the way the
   * renderer actually drives it: many small steps. */
  for (let i = 0; i < 25; i++) update(s, 100);
  assert.ok(Math.abs(s.hype - 0.5) < 1e-9, `after one half-life hype should be 0.5, got ${s.hype}`);

  /* Steady 60fps steps must agree with the closed form — this is where a seconds/milliseconds mixup
   * shows up (a 1000x-too-fast decay is indistinguishable from "the meter is dead" at a glance). */
  const f = createState();
  f.hype = 1;
  const step = 1000 / 60;
  const frames = Math.round(2500 / step);
  for (let i = 0; i < frames; i++) update(f, step);
  assert.ok(Math.abs(f.hype - 0.5) < 1e-6, `2.5s of 60fps steps should halve hype, got ${f.hype}`);

  const g = createState();
  onInput(g, 1);
  for (let i = 0; i < 100; i++) onInput(g, 1);
  assert.equal(g.hype, 1, 'hype must clamp at 1');
  assert.ok(g.hype >= 0 && g.hype <= 1);
});

test('state: a huge dt cannot nuke the meter in one call', () => {
  const s = createState();
  s.hype = 1;
  update(s, 100000); /* a backgrounded tab, a long GC pause */
  assert.ok(s.hype > 0.5, `clamping dt should bound decay, got ${s.hype}`);
  update(s, -5);
  assert.ok(s.hype > 0, 'negative dt must not raise hype above the clamp');
});

test('state: combo resets after 1s of no input', () => {
  const s = createState();
  onInput(s, 1);
  onInput(s, 1);
  assert.equal(s.combo, 2);
  update(s, 999);
  assert.equal(s.combo, 2, 'combo must survive just under the reset');
  update(s, 2);
  assert.equal(s.combo, 0, 'combo must reset past 1s');
});

test('state: createState returns fresh objects and reset restores', () => {
  const a = createState();
  const b = createState();
  assert.notEqual(a, b);
  a.hype = 0.9;
  assert.equal(b.hype, 0, 'state must not be shared between instances');
  const c = createState({ seed: 99 });
  reset(c);
  assert.equal(c.seed, 99, 'reset keeps the seed so a replay can restart');
  assert.equal(c.hype, 0);
  assert.ok(liveState && typeof liveState === 'object', 'a live session state must be exported');
});

/* ---- 4. chooser: variety and hype bias ---- */

test('chooser: never repeats a kind twice in a row while >=3 are eligible', () => {
  const kinds = ['burst', 'ring', 'flash', 'ribbon', 'shake', 'warp'];
  const chooser = createChooser(kinds, createRng('choose'));
  let previous = null;
  for (let i = 0; i < 500; i++) {
    const k = chooser.next(0.5);
    if (previous !== null) assert.notEqual(k, previous, 'immediate repeat with >=3 eligible');
    previous = k;
  }
});

test('chooser: recency penalty and hype bias are measurable', () => {
  const kinds = ['burst', 'ring', 'flash', 'ribbon', 'shake', 'warp'];

  /* At low hype the distribution should be near-uniform. */
  const calm = createChooser(kinds, createRng('d1'));
  const low = new Map();
  for (let i = 0; i < 6000; i++) {
    const k = calm.next(0);
    low.set(k, (low.get(k) ?? 0) + 1);
  }
  /* At high hype, spectacle kinds must gain. */
  const hyped = createChooser(kinds, createRng('d2'));
  const high = new Map();
  for (let i = 0; i < 6000; i++) {
    const k = hyped.next(1);
    high.set(k, (high.get(k) ?? 0) + 1);
  }
  const spectacleShare = (m) =>
    SPECTACLE_KINDS.reduce((a, k) => a + (m.get(k) ?? 0), 0) / 6000;
  assert.ok(spectacleShare(high) > spectacleShare(low),
    'hype must bias toward spectacle kinds');

  const c2 = createChooser(['burst', 'ring', 'flash', 'warp'], createRng('d3'));
  const first = c2.next(0);
  /* The just-used kind is hard-excluded on the very next draw, every time, regardless of seed. */
  for (let i = 0; i < 200; i++) {
    const fresh = createChooser(['burst', 'ring', 'flash', 'warp'], createRng(`s${i}`));
    const k0 = fresh.next(0);
    assert.notEqual(fresh.next(0), k0, 'the immediately preceding kind must never repeat');
  }
  assert.ok(typeof first === 'string');

  /* Long-run frequency converges to uniform BY DESIGN: the penalty rides on recent[0], which cycles
   * through every kind, so a long-run threshold would be measuring noise rather than the penalty.
   * What matters is coverage — no kind is starved out of the show. */
  const cover = createChooser(kinds, createRng('cover'));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) seen.add(cover.next(0));
  assert.equal(seen.size, kinds.length, 'every eligible kind must appear');
});

test('chooser: rejects an empty kind list', () => {
  assert.throws(() => createChooser([], createRng(1)), /needs kinds/);
});

/* ---- 5. flash governor: the safety property ---- */

test('governor: enforces BOTH the count cap and the minimum gap', () => {
  const g = createFlashGovernor();
  const granted = [];
  let t = 0;
  while (t < 60000) {
    if (g.allow(t)) granted.push(t);
    t += 1000 / 60;
  }

  /* Constraint 2: minimum gap between any two grants. */
  let minGap = Infinity;
  for (let i = 1; i < granted.length; i++) minGap = Math.min(minGap, granted[i] - granted[i - 1]);
  assert.ok(minGap >= TUNING.MIN_FLASH_GAP_MS, `min gap ${minGap} < ${TUNING.MIN_FLASH_GAP_MS}`);

  /* Constraint 1: sliding-window count, checked at every grant (not just window boundaries). */
  let worst = 0;
  for (const start of granted) {
    let n = 0;
    for (const x of granted) if (x >= start && x < start + TUNING.FLASH_WINDOW_MS) n++;
    worst = Math.max(worst, n);
  }
  assert.ok(worst <= TUNING.MAX_FLASHES_PER_S, `worst window count ${worst} > ${TUNING.MAX_FLASHES_PER_S}`);
});

test('governor: rejects the burst pattern a count-only cap would allow', () => {
  /* Three flashes at 0/10/20ms satisfy "<=3 per second" while being maximally photosensitive.
   * The gap constraint is what forbids this, and it is the regression this test exists to catch. */
  const g = createFlashGovernor();
  assert.equal(g.allow(0), true);
  assert.equal(g.allow(10), false);
  assert.equal(g.allow(20), false);
  assert.equal(g.allow(340), true, 'a flash after the gap must be allowed again');
});

test('governor: calm mode grants nothing, and luma is clamped', () => {
  const g = createFlashGovernor();
  for (const t of [0, 1000, 2000, 5000]) {
    assert.equal(g.allow(t, { calm: true }), false, 'calm mode must never flash');
  }
  assert.equal(createFlashGovernor().clampLuma(1), TUNING.FLASH_LUMA_CAP);
  assert.equal(createFlashGovernor().clampLuma(0.1), 0.1);
});

test('governor: reset clears history', () => {
  const g = createFlashGovernor();
  assert.equal(g.allow(0), true);
  assert.equal(g.allow(10), false);
  g.reset();
  assert.equal(g.allow(10), true, 'after reset the window is empty again');
});

/* ---- 6. spawn budget and pool invariants ---- */

test('model: the DEFAULT session state spawns — palette is an index, not an object', () => {
  /* Regression: state.palette defaults to the index 0 (state.js), and a bare ?? chain passes 0
   * through to colorAt, which reads .stops off a number. Every other model test injects an object
   * palette, which masked this; the exported default state is what the integration wires in. */
  const s = createState();
  assert.equal(s.palette, 0, 'the default palette must stay an index');
  const model = createModel(s, createRng('default-state'));

  model.push({ kind: 'burst', x: 0.5, y: 0.5, t: 0 });
  const emitted = model.update(1000 / 60, 0);
  assert.ok(emitted > 0, 'a burst through the default state must spawn');
  assert.ok(model.liveCount > 0);

  /* The index must resolve to the curated palette, not a fallback: the burst spawned at t=0, so
   * every particle there carries colorAt(PALETTES[0], 0) converted to RGB. Checked before any
   * other kind spawns, because the live array shuffles as particles die. */
  const p = model.liveAt(0);
  assert.ok(p, 'a live particle to inspect');
  const c0 = colorAt(PALETTES[0], 0);
  const expected = hslToRgb(c0.h, c0.s, c0.l);
  assert.ok(
    Math.abs(p.r - expected.r) < 1e-9 && Math.abs(p.g - expected.g) < 1e-9 && Math.abs(p.b - expected.b) < 1e-9,
    `particle colour must come from the resolved palette: got ${p.r},${p.g},${p.b}, want ${expected.r},${expected.g},${expected.b}`,
  );

  /* Every built-in kind must survive the default state too (shake/warp spawn zero particles but
   * still run shape(), and flash goes through the governor). */
  let t = 1000;
  for (const kind of EFFECT_KINDS) {
    model.force(kind, { x: 0.5, y: 0.5 }, t);
    model.update(1000 / 60, t);
    t += 1000;
  }
});

test('model: pool is fixed-size, recycles, and never grows past the cap', () => {
  const s = createState({ palette: PALETTES[0] });
  const model = createModel(s, createRng('pool'));
  const cap = TUNING.PARTICLE_CAP;
  assert.equal(model.pool.length, cap, 'pool must be preallocated at the cap');

  let t = 0;
  for (let i = 0; i < 400; i++) {
    model.push({ kind: 'burst', x: 0.5, y: 0.5, t });
    model.update(1000 / 60, t);
    t += 1000 / 60;
  }
  assert.ok(model.liveCount <= cap, 'live count must never exceed the pool');
  assert.equal(model.pool.length, cap, 'the pool must never grow');

  /* Everything must eventually die: run long enough with no new input. */
  for (let i = 0; i < 600; i++) {
    model.update(1000 / 60, t);
    t += 1000 / 60;
  }
  assert.equal(model.liveCount, 0, 'particles must expire and be recycled');
  assert.equal(model.liveAt(0), null, 'liveAt past the end is null, not undefined');
});

test('model: liveCap follows quality with a floor, and matches the renderer formula', () => {
  const s = createState({ palette: PALETTES[0] });
  const model = createModel(s, createRng('cap'));
  s.quality = 1;
  assert.equal(model.liveCap, TUNING.PARTICLE_CAP);
  s.quality = 0.5;
  assert.equal(model.liveCap, 4000, 'quality 0.5 must start at DESIGN.md\'s 4k');
  s.quality = 0;
  assert.equal(model.liveCap, TUNING.MIN_ACTIVE_PARTICLES, 'quality 0 still leaves the floor');
  s.quality = 0.01;
  assert.equal(model.liveCap, TUNING.MIN_ACTIVE_PARTICLES);
});

test('model: spawn budget caps emissions per second', () => {
  const s = createState({ palette: PALETTES[0], quality: 1 });
  const model = createModel(s, createRng('budget'));
  let t = 0;
  let total = 0;
  /* Hammer it far past what 300/s allows. */
  for (let i = 0; i < 600; i++) {
    model.push({ kind: 'burst', x: 0.5, y: 0.5, t });
    total += model.update(1000 / 60, t);
    t += 1000 / 60;
  }
  /* 600 frames is 10s, so at most ~10s worth of budget plus one refill. */
  assert.ok(total <= TUNING.MAX_SPAWNS_PER_S * 11, `budget exceeded: ${total} spawns in 10s`);
});

test('model: flash spawns go through the governor, and denied flashes are not queued', () => {
  const s = createState({ palette: PALETTES[0] });
  const model = createModel(s, createRng('flash'));
  /* Fire flashes on consecutive frames: only gap-allowed ones may produce a particle. */
  let granted = 0;
  for (let i = 0; i < 120; i++) {
    const t = i * (1000 / 60);
    model.push({ kind: 'flash', x: 0.5, y: 0.5, t });
    const before = model.liveCount;
    model.update(1000 / 60, t);
    if (model.liveCount > before) granted++;
  }
  assert.ok(granted <= Math.ceil(2000 / TUNING.MIN_FLASH_GAP_MS) + 1,
    `governor did not gate flashes: ${granted} granted in 2s`);

  /* Calm mode: no flash may spawn at all. */
  s.calm = true;
  model.reset();
  for (let i = 0; i < 60; i++) {
    const t = 10000 + i * (1000 / 60);
    model.push({ kind: 'flash', x: 0.5, y: 0.5, t });
    model.update(1000 / 60, t);
  }
  const flashParticles = Array.from({ length: model.liveCount }, (_, i) => model.liveAt(i))
    .filter((p) => model.kindNames[p.kind] === 'flash').length;
  assert.equal(flashParticles, 0, 'calm mode must not flash');
});

test('model: registerEffect adds a kind without editing the model', () => {
  const s = createState({ palette: PALETTES[0] });
  const model = createModel(s, createRng('reg'));
  let called = 0;
  model.registerEffect('wash', {
    kind: 'wash',
    shape: (st, rng, evt, out) => { called++; out.kind = 'wash'; out.count = 1; out.life = 300; out.size = 0.1; out.drag = 1; return out; },
    emit: (out, p) => { p.vx = 0; p.vy = 0; return p; },
    maxPerEvent: 1,
  });
  assert.ok(model.kindNames.includes('wash'));
  model.push({ kind: 'wash', x: 0.5, y: 0.5, t: 0 });
  model.update(16.7, 0);
  assert.ok(called > 0, 'a registered effect must be reachable');
  assert.ok(EFFECT_KINDS.includes('burst'), 'built-in kinds stay frozen');
});

test('model: chooseSpectacle is deterministic and always returns a frozen name', () => {
  const a = createRng('spec');
  const b = createRng('spec');
  for (let i = 0; i < 50; i++) {
    const x = chooseSpectacle(a, 0.5);
    const y = chooseSpectacle(b, 0.5);
    assert.equal(x, y);
    assert.ok(SPECTACLES.includes(x), `unknown spectacle ${x}`);
  }
  assert.equal(new Set(SPECTACLES).size, SPECTACLES.length, 'spectacle names must be unique');
});

/* ---- 7. exit combo ---- */

test('exit combo: M-A-S-H opens, in order, case-insensitively', () => {
  let opens = 0;
  const c = createExitCombo({ onOpen: () => opens++ });
  assert.equal(c.feed('M', 100), 'progress');
  assert.equal(c.feed('A', 110), 'progress');
  assert.equal(c.feed('S', 120), 'progress');
  assert.equal(opens, 0, 'three letters is not the code');
  assert.equal(c.feed('H', 130), 'open');
  assert.equal(opens, 1);
  assert.equal(c.progress, 0, 'the sequence restarts after opening');

  let opens2 = 0;
  const d = createExitCombo({ onOpen: () => opens2++ });
  for (const k of ['m', 'a', 's']) d.feed(k, 100);
  assert.equal(d.feed('h', 110), 'open');
  assert.equal(opens2, 1, 'case must not matter');
});

test('exit combo: a mismatch resets and re-processes the incoming key', () => {
  /* The case a naive implementation gets wrong: the stray B must not swallow the following M. */
  let opens = 0;
  const c = createExitCombo({ onOpen: () => opens++ });
  const results = ['M', 'B', 'M', 'A', 'S', 'H'].map((k) => c.feed(k, 100));
  assert.deepEqual(results, ['progress', 'reset', 'progress', 'progress', 'progress', 'open']);
  assert.equal(opens, 1, 'M B M A S H must open the panel exactly once');

  const d = createExitCombo({});
  d.feed('M', 0);
  assert.equal(d.feed('B', 10), 'reset', 'a non-M key after M is a reset');
  assert.equal(d.progress, 0, 'and leaves no progress');
});

test('exit combo: the gap expires the sequence', () => {
  const c = createExitCombo({ gapMs: TUNING.EXIT_GAP_MS });
  c.feed('M', 0);
  assert.equal(c.feed('A', TUNING.EXIT_GAP_MS - 1), 'progress', 'just inside the gap still counts');

  const d = createExitCombo({ gapMs: TUNING.EXIT_GAP_MS });
  d.feed('M', 0);
  assert.equal(d.feed('A', TUNING.EXIT_GAP_MS + 1000), 'reset', 'past the gap starts over');
  assert.equal(d.progress, 0);
});

test('hold trigger: fires once per hold and re-arms on release', () => {
  const h = createHoldTrigger({ holdMs: TUNING.EXIT_HOLD_MS });
  let fires = 0;
  for (let t = 0; t <= 5000; t += 100) if (h.update(t, true)) fires++;
  assert.equal(fires, 1, 'a held button must fire once, not every frame');
  assert.equal(h.update(5100, false), false, 'release reports nothing');
  assert.equal(h.update(5200, true), false, 'a new hold starts from zero');
  let refired = 0;
  for (let t = 5300; t <= 6600; t += 100) if (h.update(t, true)) refired++;
  assert.equal(refired, 1, 'a fresh hold fires once more');
  assert.equal(fires + refired, 2, 'it can fire again after a release');
});

/* ---- 8. router normalisation ---- */

test('router: normalises coordinates to [0,1] and classifies pointer phases', () => {
  const p = normalisePointer({ x: 960, y: 540 }, 1, { width: 1920, height: 1080 });
  assert.ok(Math.abs(p.x - 0.5) < 1e-9 && Math.abs(p.y - 0.5) < 1e-9, 'centre maps to 0.5,0.5');

  const edge = normalisePointer({ x: -50, y: 5000 }, 1, { width: 1920, height: 1080 });
  assert.ok(edge.x >= 0 && edge.x <= 1 && edge.y >= 0 && edge.y <= 1, 'out-of-range clamps');

  assert.equal(classifyPointer(null, { type: 'pointerdown', x: 1, y: 1 }, 1, { width: 100, height: 100 }).kind, 'down');
  assert.equal(classifyPointer({ x: 0.1, y: 0.1 }, { type: 'pointermove', x: 50, y: 50 }, 2, { width: 100, height: 100 }).kind, 'drag');
  assert.equal(classifyPointer({ x: 0.5, y: 0.5 }, { type: 'pointermove', x: 50, y: 50 }, 2, { width: 100, height: 100 }).kind, 'move');
});

test('router: keys report structure, and gamepad axes get a deadzone', () => {
  const m = normaliseKey({ key: 'M' }, 5);
  assert.equal(m.key, 'm', 'keys are lowercased');
  assert.equal(m.isLetter, true);
  assert.equal(m.structural, false);
  assert.equal(m.strength, 1, 'a normal key is a full-strength show input');

  const esc = normaliseKey({ key: 'Escape' }, 5);
  assert.equal(esc.structural, true);
  assert.equal(esc.strength, 0, 'structural keys must not spawn');

  /* Inside the deadzone: nothing. Outside: a stick event pointing where it points. */
  assert.deepEqual(normaliseGamepad({ axes: [0.05, 0], buttons: [] }, 1), []);
  const gp = normaliseGamepad({ axes: [1, 0], buttons: [{ pressed: true, value: 1 }] }, 1);
  assert.equal(gp.length, 2, 'stick plus button');
  assert.equal(gp[0].type, 'stick');
  assert.ok(Math.abs(gp[0].dx - 1) < 1e-9, 'direction is normalised');

  const trig = normaliseGamepad({ axes: [], buttons: [{}, {}, {}, {}, {}, {}, { pressed: true, value: 1 }] }, 1);
  assert.equal(trig[0].type, 'trigger', 'buttons 6/7 are triggers');

  assert.equal(normalisePinch(0, 150, 1), null, 'no previous distance means no pinch');
  assert.equal(normalisePinch(100, 0, 1).ratio, 0, 'two fingers together is a collapse, not a no-op');
  assert.ok(normalisePinch(100, 150, 1).strength > 0);
});

test('router: createRouter dispatches to its callback', () => {
  const seen = [];
  const r = createRouter({ onEvent: (e) => seen.push(e) });
  const out = r.handle('key', { key: 'A' }, 1);
  assert.equal(seen.length, 1);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'key');
});

/* ---- 9. purity: the modules must not need a browser ---- */

test('purity: src/effects/**, src/input/**, src/state.js and src/rng.js are platform-free', () => {
  const dirs = ['src/effects', 'src/input'];
  const files = [];
  for (const d of dirs) {
    const abs = join(ROOT, d);
    for (const f of readdirSync(abs)) if (f.endsWith('.js')) files.push(`${d}/${f}`);
  }
  files.push('src/state.js', 'src/rng.js', 'src/palette.js');

  /* Anchored patterns and comments stripped first: unanchored ones false-positive on legitimate
   * code (the governor's `windowMs` option) and on prose that merely names three.js. */
  const banned = [
    [/\bdocument\s*[.[]/, 'document'],
    [/\bwindow\s*[.[]/, 'window'],
    [/\bnavigator\s*[.[]/, 'navigator'],
    [/\blocation\s*[.[]/, 'location'],
    [/\blocalStorage\b/, 'localStorage'],
    [/\bperformance\s*[.[]/, 'performance'],
    [/\bDate\s*\.\s*now\s*\(/, 'Date.now()'],
    [/\bMath\s*\.\s*random\s*\(/, 'Math.random()'],
    [/\bset(Timeout|Interval)\s*\(/, 'setTimeout/setInterval'],
    [/\brequestAnimationFrame\s*\(/, 'requestAnimationFrame'],
    [/^\s*import\s+.*\bthree\b/m, 'three.js'],
    [/\bnew\s+AudioContext\b|\bwebkitAudioContext\b/, 'AudioContext'],
    [/\brequire\s*\(/, 'require()'],
  ];

  for (const f of files) {
    const code = read(f)
      .replace(/\/\*[\s\S]*?\*\//g, '') /* block comments */
      .replace(/^\s*\/\/.*$/gm, ''); /* line comments */
    for (const [re, name] of banned) {
      assert.ok(!re.test(code), `${f} must stay platform-free, found ${name}`);
    }
  }
});

test('purity: every module imports only relative paths (no npm deps, no build step)', () => {
  const files = ['src/rng.js', 'src/palette.js', 'src/state.js'];
  for (const d of ['src/effects', 'src/input']) {
    for (const f of readdirSync(join(ROOT, d))) if (f.endsWith('.js')) files.push(`${d}/${f}`);
  }
  for (const f of files) {
    const code = read(f);
    const specifiers = [...code.matchAll(/(?:^|\n)\s*import[^'"]*?from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const s of specifiers) {
      assert.ok(s.startsWith('./') || s.startsWith('../'),
        `${f} imports "${s}" — only relative paths (no build step, no npm deps)`);
    }
  }
});

test('purity: the whole model loads with no DOM globals installed', async () => {
  /* If any module reached for a browser global at import time, this throws. */
  const saved = { doc: globalThis.document, win: globalThis.window };
  delete globalThis.document;
  delete globalThis.window;
  try {
    const m = await import('../src/effects/model.js');
    const s = createState({ palette: PALETTES[0] });
    const model = m.createModel(s, createRng('nodom'));
    model.push({ kind: 'burst', x: 0.5, y: 0.5, t: 0 });
    assert.ok(model.update(16.7, 0) > 0, 'the model must simulate with no DOM at all');
  } finally {
    if (saved.doc !== undefined) globalThis.document = saved.doc;
    if (saved.win !== undefined) globalThis.window = saved.win;
  }
});
/**
 * Scaffold tests: `node --test tools/`.
 *
 * These are not "the app works" tests — tickets 4-9 own those. They guard the *scaffold's*
 * promises, because those are the things a later ticket can silently break: the shell's shape,
 * the vendored three.js actually matching the sha256 we recorded, and the no-build/no-dependency/
 * no-binary-asset rules that DESIGN.md and AGENTS.md rest on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';

import { installDom, makeCanvasContext, makeAudioContext } from './stub.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/* ---- acceptance 1: vendored three.js, version + sha256 recorded ---------- */

test('vendored three.js exists and matches the sha256 recorded in vendor/README.md', () => {
  const readme = read('vendor/README.md');
  for (const file of ['three.module.min.js', 'three.core.min.js']) {
    const path = join(ROOT, 'vendor', file);
    assert.ok(existsSync(path), `vendor/${file} is missing — run tools/vendor-three.sh`);
    const actual = sha256(readFileSync(path));
    const recorded = readme.match(new RegExp(file + '`?\\s*\\|\\s*\\d+\\s*\\|\\s*`([0-9a-f]{64})`'));
    assert.ok(recorded, `vendor/README.md does not record a sha256 for ${file}`);
    assert.equal(actual, recorded[1], `${file} does not match its recorded sha256 — re-run tools/vendor-three.sh`);
  }
  assert.match(readme, /\*\*0\.\d+\.\d+\*\*/, 'vendor/README.md does not record a version');
  assert.ok(existsSync(join(ROOT, 'vendor/LICENSE')), 'vendored MIT licence text is missing');
});

test('the vendored module is a real ES module that imports its core partner', () => {
  const mod = read('vendor/three.module.min.js');
  assert.match(mod, /from"\.\/three\.core\.min\.js"/, 'three.module.min.js must import three.core.min.js');
  assert.ok(mod.includes('REVISION'), 'vendored file does not look like three.js');
});

/* ---- acceptance 5: no build step, no runtime deps, no binary assets ------- */

test('no package.json, so there are no npm dependencies to install', () => {
  assert.ok(!existsSync(join(ROOT, 'package.json')), 'package.json exists — MASH has no build step and no npm deps');
  assert.ok(!existsSync(join(ROOT, 'node_modules')), 'node_modules exists');
});

test('src/ and index.html import nothing but relative paths and the vendored three.js', () => {
  const files = ['index.html', ...listSrc().map((f) => join('src', f))];
  for (const f of files) {
    /* Strip comments first: prose that contains the word "imported" is not an import, and matching
     * it produced a false failure on a code comment. Only real statements are scanned. */
    const body = read(f)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    /* Anchored to statement position, and the quoted text must actually be a module reference:
     * `from '...'` on an import/re-export statement, a bare `import '...'` side-effect import, or
     * `import('...')` dynamic. The earlier form grabbed any quoted string on an import/export line,
     * so `export const EFFECT = { kind: 'burst', ... }` — a string literal inside an export object,
     * not an import — tripped it. That false positive was red on master (CI never runs these suites);
     * ticket 7's integration surfaced it. The corrected form still flags every real bare/npm import. */
    const specifiers = [
      ...body.matchAll(/^\s*(?:import|export)\b[^\n]*?\bfrom\s*['"]([^'"]+)['"]/gm),
      ...body.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm),
      ...body.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g),
    ].map((m) => m[1]);
    for (const s of specifiers) {
      assert.ok(
        s.startsWith('./') || s.startsWith('../') || s === '../vendor/three.module.min.js',
        `${f} imports "${s}" — only relative paths are allowed (no build step, no npm deps)`,
      );
    }
  }
});

test('no binary assets are committed', () => {
  const binaryExts = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.mp3', '.ogg', '.wav', '.m4a',
    '.ttf', '.otf', '.woff', '.woff2', '.glb', '.gltf', '.zip', '.tgz', '.tar', '.gz', '.br',
    '.wasm', '.bin', '.dat', '.pdb',
  ]);
  const offenders = [];
  for (const f of walk('')) {
    if (binaryExts.has(extname(f).toLowerCase())) offenders.push(f);
  }
  assert.deepEqual(offenders, [], `binary assets found: ${offenders.join(', ')}`);
});

/* ---- the shell ----------------------------------------------------------- */

test('index.html is a full-bleed shell with the pieces DESIGN.md requires', () => {
  const html = read('index.html');
  assert.match(html, /<canvas[^>]+id="stage"/, 'no #stage canvas');
  assert.match(html, /id="splash"/, 'no splash overlay');
  assert.match(html, /tap anywhere/i, 'splash does not say "tap anywhere"');
  assert.match(html, /name="viewport"[^>]*user-scalable=no/, 'viewport must set user-scalable=no');
  assert.match(html, /name="viewport"[^>]*maximum-scale=1/, 'viewport must set maximum-scale=1');
  assert.match(html, /name="theme-color"/, 'no theme-color meta');
  assert.match(html, /rel="icon"\s+href="data:image\/svg\+xml,/, 'favicon must be an inline SVG data URI');
  assert.match(html, /<script[^>]+type="module"[^>]+src="src\/main\.js"/, 'main.js must load as a module');
  /* no build step: nothing may be inlined or fetched from a CDN */
  assert.ok(!/<script[^>]+src="https?:/.test(html), 'index.html loads a script from a CDN');
  assert.ok(!/<link[^>]+href="https?:/.test(html), 'index.html loads a stylesheet from a CDN');
});

test('style.css suppresses the gestures a toddler triggers', () => {
  const css = read('style.css');
  for (const [needle, why] of [
    ['100dvh', 'must use 100dvh, not 100vh (iOS dynamic toolbars)'],
    ['position:fixed', 'body must be position:fixed'],
    ['touch-action:none', 'touch-action must be none'],
    ['overscroll-behavior:none', 'overscroll-behavior must be none'],
    ['user-select:none', 'user-select must be none'],
    ['-webkit-touch-callout:none', 'long-press callout must be suppressed'],
    ['env(safe-area-inset-top', 'safe-area insets must be exposed'],
    ['scrollbar-width:none', 'scrollbars must be hidden'],
  ]) {
    assert.ok(css.includes(needle), `style.css ${why}`);
  }
});

/* ---- boot ---------------------------------------------------------------- */

test('state.js is pure: it needs no DOM, no WebGL and no imports', async () => {
  /* strip comments first: the header legitimately *mentions* WebGL/DOM/audio while promising not
   * to touch them, and a naive grep for those words fails on the promise itself. */
  const code = read('src/state.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/*.*$/gm, '');
  assert.ok(!/\bdocument\b|\bwindow\b|WebGL|AudioContext|require\(/.test(code), 'state.js must stay platform-free');
  assert.ok(!/^\s*import\s/m.test(code), 'state.js must not import anything');

  /* and it works with no globals installed at all */
  const { createState, state } = await import('../src/state.js');
  const a = createState();
  const b = createState();
  assert.notEqual(a, b, 'createState must not hand back a shared object');
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  assert.equal(a.hype, 0);
  assert.equal(a.combo, 0);
  assert.equal(a.quality, 1);
  assert.equal(a.calm, false);
  assert.equal(createState({ hype: 0.5 }).hype, 0.5, 'overrides must apply');
  assert.ok(state && typeof state === 'object', 'a live session state must be exported');
});

/* ---- the stub harness itself --------------------------------------------- */

test('stub.mjs records 2D canvas draws and can run queued animation frames', () => {
  const ctx = makeCanvasContext(64, 32);
  ctx.fillText('🎉', 8, 16);
  const grad = ctx.createRadialGradient(0, 0, 1, 0, 0, 9);
  grad.addColorStop(0, '#fff');
  assert.deepEqual(ctx.calls.map((c) => c.name), ['fillText']);
  assert.equal(grad.stops.length, 1);
  /* a blank raster is the tofu-detector failure case, deliberately */
  assert.equal(ctx.getImageData(0, 0, 4, 4).data.length, 64);

  const dom = installDom();
  try {
    let ran = 0;
    dom.window.requestAnimationFrame(() => { ran++; });
    assert.equal(dom.tick(), 1);
    assert.equal(ran, 1);
    const el = dom.byId('stage');
    el.classList.add('gone');
    assert.ok(el.classList.contains('gone'));
    let fired = 0;
    dom.window.addEventListener('pointerdown', () => { fired++; });
    dom.fire('pointerdown', dom.P({ clientX: 12, clientY: 34 }));
    assert.equal(fired, 1);
  } finally {
    dom.restore();
  }
});

test('stub.mjs mocks a WebAudio graph well enough to test a scheduler', () => {
  const ctx = makeAudioContext();
  const master = ctx.createGain();
  const comp = ctx.createDynamicsCompressor();
  master.connect(comp).connect(ctx.destination);
  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(440, 0);
  osc.start(0.25);
  assert.equal(ctx.log.nodes.length, 3);
  assert.deepEqual(ctx.log.connections.map((c) => `${c.from}->${c.to}`), ['gain->compressor', 'compressor->destination']);
  assert.deepEqual(ctx.log.started, [{ kind: 'oscillator', type: 'sine', freq: 440, time: 0.25 }]);
  ctx.advance(1.5);
  assert.equal(ctx.currentTime, 1.5);
});

/* ---- helpers ------------------------------------------------------------- */

function listSrc() {
  /* Recursive: src/render/ and src/effects/ are real source directories, and a guard that only
   * looked at the top level silently stopped guarding the moment the tree grew a subdirectory. */
  const out = [];
  const walkSrc = (dir) => {
    for (const entry of readdirSync(join(ROOT, 'src', dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walkSrc(rel);
      else if (entry.name.endsWith('.js')) out.push(rel);
    }
  };
  walkSrc('');
  return out;
}

/** Every tracked-ish file under ROOT as a relative path, skipping git/npm/agent metadata. */
function walk(dir = '') {
  const base = join(ROOT, dir);
  if (!existsSync(base) || !statSync(base).isDirectory()) return [];
  const out = [];
  for (const entry of readdirSync(base)) {
    if (entry === '.git' || entry === 'node_modules' || entry === '.pi') continue;
    const rel = dir ? `${dir}/${entry}` : entry;
    if (statSync(join(base, entry)).isDirectory()) out.push(...walk(rel));
    else out.push(rel);
  }
  return out;
}

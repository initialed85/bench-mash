/**
 * ticket 6 — DOM/UI layer tests, driven by tools/stub.mjs (install the platform stubs, build
 * the modules, assert). The acceptance items this file proves headlessly:
 *
 *   - the panel is a focus-trapped aria-modal dialog (open focuses the dialog, Tab wraps at
 *     both edges, Esc closes and restores focus);
 *   - every control is a >=48px touch target (inline styles, asserted per element);
 *   - opening damps the show and closing undamps it (setDamped hook);
 *   - calm mode is a real toggle; prefers-reduced-motion boots calm with a session-only
 *     one-tap "go wild" pill; a persisted choice beats the media query;
 *   - palette (injected) / pack (from master) pickers, seed, mute, volume, intensity all drive
 *     state + hooks + mash.v1.* persistence;
 *   - toasts, the corner affordance (safe-area sizing is a style.css assertion below) and the
 *     splash behave, including coexistence with the scaffold main.js dismiss handler;
 *   - the scaffold main.js still boots clean with the ui shells present.
 *
 * What a stub cannot prove (layout, real focus order, GPU) is checked in a real browser — see
 * the PR's boot-check notes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { installDom } from './stub.mjs';
import { createPanel } from '../src/ui/panel.js';
import { createToasts } from '../src/ui/toasts.js';
import { createCornerExit } from '../src/ui/corner.js';
import { createSplash } from '../src/ui/splash.js';
import { EMOJI_PACKS } from '../src/effects/emoji-packs.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ---- helpers --------------------------------------------------------------- */

/** Injectable timers: the stub's window.setTimeout runs synchronously, which would make
 * auto-dismiss unobservable. These record instead, and runAll() fires the live ones. */
function makeTimers() {
  const list = [];
  return {
    list,
    setTimeout: (fn, ms) => { const t = { fn, ms, cancelled: false }; list.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cancelled = true; },
    pending: () => list.filter((t) => !t.cancelled).length,
    runAll: () => { for (const t of list.splice(0)) if (!t.cancelled) t.fn(); },
  };
}

const ev = (type, extra = {}) => ({ type, preventDefault() {}, stopPropagation() {}, ...extra });
const click = (el) => el.dispatchEvent(ev('click'));
const key = (el, k, extra = {}) => el.dispatchEvent(ev('keydown', { key: k, ...extra }));

/** The stub's focus() is a no-op; patch it to track "focused element" like a real browser. */
function spyFocus(dom, els) {
  for (const el of els) el.focus = () => { dom.document.activeElement = el; };
}

function freshState(over = {}) {
  return { seed: 7, hype: 0, combo: 0, palette: 0, pack: 0, calm: false, quality: 1, ...over };
}

function makePanel(dom, over = {}) {
  const state = over.state ?? freshState();
  const log = [];
  const hooks = {
    setDamped: (on) => log.push(['setDamped', on]),
    onOpen: () => log.push(['onOpen']),
    onClose: () => log.push(['onClose']),
    onCalm: (v) => log.push(['onCalm', v]),
    onMute: (v) => log.push(['onMute', v]),
    onVolume: (v) => log.push(['onVolume', v]),
    onPalette: (i) => log.push(['onPalette', i]),
    onPack: (i) => log.push(['onPack', i]),
    onIntensity: (v) => log.push(['onIntensity', v]),
    onNewShow: (s) => log.push(['onNewShow', s]),
    onReset: () => log.push(['onReset']),
    onLeaveFullscreen: () => log.push(['onLeaveFullscreen']),
    ...(over.hooks ?? {}),
  };
  const panel = createPanel({
    document: dom.document,
    window: dom.window,
    localStorage: dom.localStorage,
    state,
    hooks,
    palettes: over.palettes,
    packs: over.packs,
    newSeed: over.newSeed,
  });
  return { panel, state, log };
}

/** Depth-first walk of the stub element tree (the stub's textContent does not aggregate). */
function findAll(root, pred, out = []) {
  for (const c of root.children) {
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

/* ---- panel: dialog contract, damping, focus trap ---------------------------- */

test('panel: aria-modal dialog, damps on open/close, focus-trapped, Esc closes and restores focus', () => {
  const dom = installDom();
  try {
    const { panel, log } = makePanel(dom);
    const root = panel.el;
    assert.equal(root.getAttribute('role'), 'dialog');
    assert.equal(root.getAttribute('aria-modal'), 'true');
    assert.equal(root.getAttribute('aria-label'), 'Grown-up panel');
    assert.equal(root.getAttribute('tabindex'), '-1');
    assert.equal(panel.isOpen(), false);
    assert.equal(root.getAttribute('hidden'), '');

    const restoreTarget = dom.document.createElement('button');
    spyFocus(dom, [restoreTarget, root, ...panel.focusables]);
    dom.document.activeElement = restoreTarget;

    panel.open();
    assert.equal(panel.isOpen(), true);
    assert.equal(root.getAttribute('hidden'), null);
    /* Focus lands on the dialog itself: screen readers announce name + role, first Tab enters. */
    assert.equal(dom.document.activeElement, root);
    assert.deepEqual(log.slice(-2), [['onOpen'], ['setDamped', true]]);

    /* Tab from the last control wraps to the first … */
    const last = panel.focusables[panel.focusables.length - 1];
    dom.document.activeElement = last;
    key(root, 'Tab');
    assert.equal(dom.document.activeElement, panel.focusables[0]);
    /* … and Shift+Tab from the first (or the dialog itself) wraps to the last. */
    dom.document.activeElement = panel.focusables[0];
    key(root, 'Tab', { shiftKey: true });
    assert.equal(dom.document.activeElement, last);
    dom.document.activeElement = root;
    key(root, 'Tab', { shiftKey: true });
    assert.equal(dom.document.activeElement, last);

    /* Esc closes, undamps, and gives focus back where it came from. */
    key(root, 'Escape');
    assert.equal(panel.isOpen(), false);
    assert.equal(root.getAttribute('hidden'), '');
    assert.ok(log.some(([n, v]) => n === 'setDamped' && v === false));
    assert.ok(log.some(([n]) => n === 'onClose'));
    assert.equal(dom.document.activeElement, restoreTarget);

    /* open() is idempotent while open; close() is a no-op while closed. */
    panel.open();
    panel.open();
    assert.ok(log.filter(([n]) => n === 'onOpen').length >= 2);
    panel.close();
    panel.close();
    assert.equal(panel.isOpen(), false);
  } finally { dom.restore(); }
});

test('panel: every control is a >=48px touch target', () => {
  const dom = installDom();
  try {
    const { panel } = makePanel(dom, { palettes: [{ id: 'a', name: 'Alpha', stops: [{ h: 200, s: 90, l: 60 }] }] });
    assert.ok(panel.focusables.length >= 10, 'expected the full control set');
    for (const f of panel.focusables) {
      assert.ok(f.tagName === 'BUTTON' || f.tagName === 'INPUT', `unexpected control ${f.tagName}`);
      assert.equal(f.style.minHeight, '48px');
      assert.equal(f.style.minWidth, '48px');
    }
    assert.equal(panel.goWild.style.minHeight, '48px');
  } finally { dom.restore(); }
});

/* ---- calm mode -------------------------------------------------------------- */

test('panel: calm toggle writes state, persists under mash.v1.*, and notifies the model', () => {
  const dom = installDom();
  try {
    const { panel, state, log } = makePanel(dom);
    const calmBtn = panel.focusables.find((f) => f.getAttribute('role') === 'switch');
    assert.ok(calmBtn, 'calm toggle must exist');
    assert.equal(calmBtn.getAttribute('aria-checked'), 'false');
    click(calmBtn);
    assert.equal(state.calm, true);
    assert.equal(calmBtn.getAttribute('aria-checked'), 'true');
    assert.equal(dom.localStorage.getItem('mash.v1.calm'), '1');
    assert.ok(log.some(([n, v]) => n === 'onCalm' && v === true));
    click(calmBtn);
    assert.equal(state.calm, false);
    assert.equal(dom.localStorage.getItem('mash.v1.calm'), '0');
  } finally { dom.restore(); }
});

test('panel: prefers-reduced-motion boots calm with a session-only one-tap go-wild pill', () => {
  const dom = installDom({ media: { '(prefers-reduced-motion: reduce)': true } });
  try {
    const { panel, state, log } = makePanel(dom);
    assert.equal(state.calm, true, 'reduced motion must start calm');
    assert.equal(panel.goWild.getAttribute('hidden'), null, 'go-wild pill must be visible');
    click(panel.goWild);
    assert.equal(state.calm, false);
    assert.equal(panel.goWild.getAttribute('hidden'), '', 'pill hides once calm is off');
    /* Session-only on purpose: the OS preference re-applies next boot; the panel toggle is
     * the persisted path. */
    assert.equal(dom.localStorage.getItem('mash.v1.calm'), null);
    assert.ok(log.some(([n, v]) => n === 'onCalm' && v === true), 'boot sync fired onCalm(true)');
  } finally { dom.restore(); }
});

test('panel: a persisted calm choice beats the reduced-motion boot default', () => {
  const dom = installDom({
    media: { '(prefers-reduced-motion: reduce)': true },
    localStorage: { 'mash.v1.calm': '0' },
  });
  try {
    const { panel, state } = makePanel(dom);
    assert.equal(state.calm, false);
    assert.equal(panel.goWild.getAttribute('hidden'), '', 'no pill: this was a deliberate choice');
  } finally { dom.restore(); }
});

/* ---- pickers, seed, sound, intensity ---------------------------------------- */

test('panel: palette picker (injected) and emoji pack picker (from master) drive state + hooks', () => {
  const dom = installDom();
  try {
    const palettes = [
      { id: 'a', name: 'Alpha', stops: [{ h: 200, s: 90, l: 60 }] },
      { id: 'b', name: 'Beta' },
    ];
    const { panel, state, log } = makePanel(dom, { palettes });

    const paletteBtns = panel.focusables.filter((f) => f.textContent === 'Alpha' || f.textContent === 'Beta');
    assert.equal(paletteBtns.length, 2);
    click(paletteBtns[1]);
    assert.equal(state.palette, 1);
    assert.equal(paletteBtns[1].getAttribute('aria-pressed'), 'true');
    assert.equal(paletteBtns[0].getAttribute('aria-pressed'), 'false');
    assert.ok(log.some(([n, v]) => n === 'onPalette' && v === 1));

    /* Packs default to EMOJI_PACKS from master; the shape fallback is never offered. */
    const packBtns = panel.focusables.filter((f) => EMOJI_PACKS.some((p) => f.textContent.includes(p.name)));
    assert.equal(packBtns.length, EMOJI_PACKS.length);
    assert.ok(!panel.focusables.some((f) => f.textContent.includes('Shapes')));
    click(packBtns[2]);
    assert.equal(state.pack, 2);
    assert.equal(packBtns[2].getAttribute('aria-pressed'), 'true');
    assert.ok(log.some(([n, v]) => n === 'onPack' && v === 2));
  } finally { dom.restore(); }
});

test('panel: palette picker degrades to a note when no palettes are injected', () => {
  const dom = installDom();
  try {
    const { panel } = makePanel(dom);
    const note = findAll(panel.el, (c) => c.className === 'panel-note')
      .find((n) => n.textContent.includes('Palette picker'));
    assert.ok(note, 'expected a graceful note instead of an empty picker');
  } finally { dom.restore(); }
});

test('panel: seed display and New show (injected + random uint32 paths)', () => {
  const dom = installDom();
  try {
    const { panel, state, log } = makePanel(dom, { state: freshState({ seed: 42 }), newSeed: () => 1234 });
    const seedSpan = findAll(panel.el, (c) => c.className === 'seed-value')[0];
    assert.ok(seedSpan);
    assert.equal(seedSpan.textContent, '42');
    const newShowBtn = panel.focusables.find((f) => f.textContent === 'New show');
    click(newShowBtn);
    assert.equal(state.seed, 1234);
    assert.equal(seedSpan.textContent, '1234');
    assert.ok(log.some(([n, v]) => n === 'onNewShow' && v === 1234));
    /* sync() re-reads external state changes (the integrator calls it after reset/new show). */
    state.seed = 99;
    panel.sync();
    assert.equal(seedSpan.textContent, '99');
  } finally { dom.restore(); }
});

test('panel: New show without an injected seed produces a uint32', () => {
  const dom = installDom();
  try {
    const { panel, state } = makePanel(dom);
    click(panel.focusables.find((f) => f.textContent === 'New show'));
    assert.ok(Number.isInteger(state.seed) && state.seed >= 0 && state.seed < 0x100000000);
  } finally { dom.restore(); }
});

test('panel: mute, volume and intensity drive hooks + persistence', () => {
  const dom = installDom();
  try {
    const { panel, state, log } = makePanel(dom, { state: freshState({ muted: false }) });
    const muteBtn = panel.focusables.find((f) => f.textContent.startsWith('Sound'));
    assert.equal(muteBtn.getAttribute('aria-pressed'), 'true'); /* sound on */
    click(muteBtn);
    assert.equal(state.muted, true, 'muted mirrored into state when the field exists');
    assert.equal(muteBtn.textContent, 'Sound: off');
    assert.equal(muteBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(dom.localStorage.getItem('mash.v1.muted'), '1');
    assert.ok(log.some(([n, v]) => n === 'onMute' && v === true));

    const vol = panel.focusables.find((f) => f.getAttribute('aria-label') === 'Volume');
    vol.value = '60';
    vol.dispatchEvent(ev('input'));
    assert.ok(log.some(([n, v]) => n === 'onVolume' && Math.abs(v - 0.6) < 1e-9));
    assert.equal(dom.localStorage.getItem('mash.v1.volume'), '0.6');

    const inten = panel.focusables.find((f) => f.getAttribute('aria-label') === 'Intensity');
    inten.value = '40';
    inten.dispatchEvent(ev('input'));
    assert.ok(log.some(([n, v]) => n === 'onIntensity' && Math.abs(v - 0.4) < 1e-9));
    assert.equal(dom.localStorage.getItem('mash.v1.intensity'), '0.4');
  } finally { dom.restore(); }
});

test('panel: Leave full screen and Reset call their hooks', () => {
  const dom = installDom();
  try {
    const { panel, log } = makePanel(dom);
    click(panel.focusables.find((f) => f.textContent === 'Leave full screen'));
    click(panel.focusables.find((f) => f.textContent === 'Reset'));
    assert.ok(log.some(([n]) => n === 'onLeaveFullscreen'));
    assert.ok(log.some(([n]) => n === 'onReset'));
  } finally { dom.restore(); }
});

test('panel: persisted prefs are applied at boot and synced through hooks', () => {
  const dom = installDom({
    localStorage: {
      'mash.v1.muted': '1', 'mash.v1.volume': '0.25', 'mash.v1.intensity': '0.5',
      'mash.v1.palette': '2', 'mash.v1.pack': '3',
    },
  });
  try {
    const { panel, state, log } = makePanel(dom, { state: freshState({ muted: false }) });
    assert.equal(state.muted, true);
    assert.equal(state.palette, 2);
    assert.equal(state.pack, 3);
    assert.ok(log.some(([n, v]) => n === 'onMute' && v === true));
    assert.ok(log.some(([n, v]) => n === 'onVolume' && v === 0.25));
    assert.ok(log.some(([n, v]) => n === 'onIntensity' && v === 0.5));
    const vol = panel.focusables.find((f) => f.getAttribute('aria-label') === 'Volume');
    assert.equal(vol.value, '25');
    const inten = panel.focusables.find((f) => f.getAttribute('aria-label') === 'Intensity');
    assert.equal(inten.value, '50');
  } finally { dom.restore(); }
});

/* ---- toasts ------------------------------------------------------------------ */

test('toasts: show/dismiss, action buttons, cap and dismissAll', () => {
  const dom = installDom();
  try {
    const timers = makeTimers();
    const toasts = createToasts({
      document: dom.document, window: dom.window,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    });
    assert.equal(toasts.el.getAttribute('aria-live'), 'polite');

    toasts.show('hello');
    assert.equal(toasts.count, 1);
    assert.equal(toasts.el.children[0].textContent, 'hello');
    assert.equal(timers.pending(), 1);
    assert.equal(timers.list[0].ms, 4200);
    timers.runAll();
    assert.equal(toasts.count, 0);

    let acted = false;
    toasts.show('entered calm mode — device too slow', {
      action: { label: 'Go wild', onAction: () => { acted = true; } },
    });
    const actionBtn = toasts.el.children[0].children[0];
    assert.equal(actionBtn.textContent, 'Go wild');
    assert.equal(actionBtn.style.minHeight, '48px');
    click(actionBtn);
    assert.ok(acted);
    assert.equal(toasts.count, 0, 'action click dismisses its toast');

    toasts.show('a'); toasts.show('b'); toasts.show('c'); toasts.show('d');
    assert.equal(toasts.count, 3, 'capped, oldest dropped');
    toasts.dismissAll();
    assert.equal(toasts.count, 0);
  } finally { dom.restore(); }
});

/* ---- corner exit affordance --------------------------------------------------- */

test('corner exit: hold callbacks, 60s hint armed by start(), progress feedback, stop() disarms', () => {
  const dom = installDom();
  try {
    const timers = makeTimers();
    const holds = [];
    const corner = createCornerExit({
      document: dom.document, window: dom.window,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      onHoldStart: () => holds.push('start'),
      onHoldEnd: () => holds.push('end'),
    });
    const el = corner.el;
    el.dispatchEvent(ev('pointerdown', { pointerId: 1 }));
    assert.deepEqual(holds, ['start']);
    assert.ok(el.classList.contains('holding'));
    assert.equal(corner.holding, true);
    el.dispatchEvent(ev('pointerup', { pointerId: 1 }));
    assert.deepEqual(holds, ['start', 'end']);
    assert.ok(!el.classList.contains('holding'));
    /* pointercancel and pointerleave also break the hold */
    el.dispatchEvent(ev('pointerdown', { pointerId: 1 }));
    el.dispatchEvent(ev('pointercancel', { pointerId: 1 }));
    assert.deepEqual(holds, ['start', 'end', 'start', 'end']);

    /* the hint is armed by start() and lands after 60s of show */
    corner.start();
    assert.equal(timers.pending(), 1);
    assert.equal(timers.list[0].ms, 60000);
    timers.runAll();
    assert.ok(el.classList.contains('hinted'));

    /* stop() before it fires cancels it */
    const el2 = dom.document.createElement('div');
    const corner2 = createCornerExit({
      el: el2, document: dom.document, window: dom.window, hintAfterMs: 5000,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    });
    corner2.start();
    assert.equal(timers.pending(), 1);
    corner2.stop();
    timers.runAll();
    assert.equal(timers.pending(), 0, 'cancelled timer must not fire');
    assert.ok(!el2.classList.contains('hinted'));

    /* progress feedback lands in dataset (and --hold in a real browser) */
    corner.setHoldProgress(0.5);
    assert.equal(el.dataset.hold, '0.50');
    corner.setHoldProgress(2);
    assert.equal(el.dataset.hold, '1.00', 'clamped');
  } finally { dom.restore(); }
});

/* ---- splash ------------------------------------------------------------------- */

test('splash: onGesture fires once even when the scaffold handler already faded it, fullscreen best-effort', () => {
  const dom = installDom();
  try {
    const timers = makeTimers();
    const gestures = [];
    let fsCalls = 0;
    dom.document.documentElement.requestFullscreen = () => { fsCalls++; return Promise.resolve(); };
    const splashEl = dom.document.createElement('div');
    dom.document.body.appendChild(splashEl);
    /* simulate the scaffold main.js dismissSplash having run first: visual already handled */
    splashEl.dataset.dismissed = '1';
    splashEl.classList.add('gone');

    const splash = createSplash({
      document: dom.document, window: dom.window, el: splashEl,
      setTimeout: timers.setTimeout,
      onGesture: (source) => gestures.push(source),
    });
    dom.fire('pointerdown', dom.P());
    assert.equal(gestures.length, 1, 'audio unlock hook must still fire');
    assert.equal(gestures[0], 'pointerdown');
    assert.equal(splash.dismissed, true);
    assert.equal(fsCalls, 1, 'fullscreen requested best-effort');
    dom.fire('keydown', dom.K('a'));
    dom.fire('touchstart', dom.P());
    assert.equal(gestures.length, 1, 'once only');
    assert.equal(timers.pending(), 0, 'visual already dismissed: no removal scheduled');
  } finally { dom.restore(); }
});

test('splash: removes itself after the fade when it owns the dismissal', () => {
  const dom = installDom();
  try {
    const timers = makeTimers();
    const gestures = [];
    const splashEl = dom.document.createElement('div');
    dom.document.body.appendChild(splashEl);
    const splash = createSplash({
      document: dom.document, window: dom.window, el: splashEl,
      setTimeout: timers.setTimeout,
      onGesture: (s) => gestures.push(s),
    });
    dom.fire('keydown', dom.K('Escape'));
    assert.equal(gestures.length, 1);
    assert.equal(splashEl.dataset.dismissed, '1');
    assert.ok(splashEl.classList.contains('gone'));
    assert.equal(timers.pending(), 1);
    assert.equal(timers.list[0].ms, 450);
    timers.runAll();
    assert.equal(splashEl.parentNode, null);
  } finally { dom.restore(); }
});

/* ---- shell + boot --------------------------------------------------------------- */

test('shell: corner respects safe-area insets and >=96px; panel card scrolls; splash stays honest', () => {
  const css = readFileSync(join(ROOT, 'style.css'), 'utf8');
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.match(css, /#corner-exit\{[^}]*top:var\(--safe-top\)/);
  assert.match(css, /#corner-exit\{[^}]*left:var\(--safe-left\)/);
  assert.match(css, /#corner-exit\{[^}]*width:96px/);
  assert.match(css, /#corner-exit\{[^}]*height:96px/);
  /* body is touch-action:none — the panel card must opt back into vertical panning. */
  assert.match(css, /\.panel-card\{[^}]*touch-action:pan-y/);
  assert.match(css, /\.panel-card\{[^}]*overscroll-behavior:contain/);
  assert.match(css, /\.panel-card button\{[^}]*min-height:48px/);
  assert.match(html, /tap anywhere/i);
  assert.match(html, /hint-sub/);
  assert.match(html, /id="corner-exit"/);
  assert.match(html, /id="toasts"/);
  assert.match(html, /id="panel"[^>]*role="dialog"[^>]*aria-modal="true"/);
});

test('scaffold main.js still boots clean with the ui shells present', async () => {
  const dom = installDom();
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a);
  try {
    await import('../src/main.js');
    assert.ok(globalThis.window.__MASH__, 'window.__MASH__ must exist');
    /* No WebGL under stubs: the show stays dead and the page stays alive (main.js's contract). */
    assert.equal(globalThis.window.__MASH__.frames, 0);
    assert.ok(warns.some(([msg]) => String(msg).includes('WebGL unavailable')));
  } finally {
    console.warn = origWarn;
    dom.restore();
  }
});
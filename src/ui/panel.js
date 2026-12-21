/**
 * MASH — the grown-up panel (ticket 6).
 *
 * DESIGN.md "Exit and the parent panel": the panel is the app's only accessibility surface, so
 * it is real DOM — role="dialog", aria-modal, focus-trapped, keyboard-navigable, every control
 * a >=48px touch target. Opening it DAMPS the show (hype decays fast, flashes off, volume
 * ducks) so it is visibly a different mode and a child does not think it is more fun.
 *
 * The damping and the audio/palette/pack wiring cross module boundaries whose owners are other
 * tickets, so this file defines a small hooks interface and the integrator (ticket 7) wires it
 * (full contract noted on ticket 6):
 *
 *   createPanel(opts) -> { el, open(), close(), isOpen(), setCalm(v, opts?), sync(),
 *                          focusables, goWild }
 *
 *   opts.state       session state object (default: the src/state.js singleton). The panel
 *                    writes state.calm / palette / pack / seed directly, and state.muted only
 *                    when the field exists (master's scaffold state has no `muted`; t4's does).
 *   opts.palettes    [{id, name, stops?}] — INJECTED by the integrator with PALETTES from
 *                    src/palette.js (t4 branch, not on master, so this file must not import
 *                    it). An empty list renders a "loads with the show" note.
 *   opts.packs       [{id, name, glyphs?}] — defaults to EMOJI_PACKS from
 *                    src/effects/emoji-packs.js (on master, pure data — safe to import). The
 *                    shape-only fallback pack is deliberately NOT offered: it is a fallback,
 *                    not a choice (emoji-packs.js).
 *   opts.newSeed     () => seed for "New show" (default: a random uint32).
 *   opts.hooks       all optional, all guarded:
 *                      setDamped(on)   THE damping call — true on open, false on close.
 *                                       Integrator implements: hype decay x~8, flash spawns
 *                                       suppressed, volume ducked to <=0.2.
 *                      onOpen/onClose  integrator resets the exit combo + hold trigger here and
 *                                       gates the input router on isOpen().
 *                      onCalm(calm) onMute(muted) onVolume(v01) onPalette(i) onPack(i)
 *                      onIntensity(v01) onNewShow(seed) onReset() onLeaveFullscreen()
 *                    The first four fire ONCE at construction with the applied persisted
 *                    values — a single sync point for the integrator.
 *
 *   Close paths owned here: Esc, the big x button, scrim tap, Resume. GAMEPAD B is the
 *   integrator's (the input layer owns gamepads): call panel.close() on the B edge.
 *
 * Calm mode is a real mode with a real toggle — the media query only picks the boot default:
 *   - persisted mash.v1.calm wins over everything;
 *   - absent + prefers-reduced-motion -> state.calm = true AND the floating one-tap "Go wild"
 *     pill appears; tapping it clears calm for this session only (NOT persisted — the OS
 *     preference re-applies next boot; the panel toggle is the persisted path);
 *   - the model enforces the mechanics (no shake, fewer particles); UI owns toggle + affordance.
 *
 * Persistence lives under mash.v1.* and is never required: every read/write is try/catch.
 * No top-level side effects; all platform access happens inside the factory.
 */
import { EMOJI_PACKS } from '../effects/emoji-packs.js';
import { state as liveState } from '../state.js';

/** localStorage is never required (private mode, blocked storage): every access is guarded. */
function readPref(store, name) {
  if (!store) return undefined;
  try {
    const v = store.getItem(`mash.v1.${name}`);
    return v === null || v === undefined ? undefined : v;
  } catch { return undefined; }
}
function writePref(store, name, value) {
  if (!store) return;
  try { store.setItem(`mash.v1.${name}`, String(value)); } catch { /* never required */ }
}
function prefNumber(store, name, fallback) {
  const v = Number.parseFloat(readPref(store, name) ?? '');
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
}

function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }

function prefersReducedMotion(win) {
  try {
    return typeof win.matchMedia === 'function'
      && win.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch { return false; }
}

/** >=48px touch target, guaranteed inline so the DOM stub tests can assert it (CSS enforces it too). */
function bigTouch(el) {
  el.style.minHeight = '48px';
  el.style.minWidth = '48px';
  return el;
}

function make(doc, tag, props = {}) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else el.setAttribute(k, String(v));
  }
  return el;
}

function button(doc, label, onClick, extra = {}) {
  const b = make(doc, 'button', { type: 'button', class: extra.class ?? 'panel-btn' });
  b.textContent = String(label);
  if (extra.ariaLabel) b.setAttribute('aria-label', extra.ariaLabel);
  if (extra.pressed !== undefined) b.setAttribute('aria-pressed', String(extra.pressed));
  bigTouch(b);
  b.addEventListener('click', onClick);
  return b;
}

function range(doc, label, value01, onInput) {
  const r = make(doc, 'input', { type: 'range', min: '0', max: '100', 'aria-label': label });
  r.value = String(Math.round(value01 * 100));
  bigTouch(r);
  r.addEventListener('input', () => onInput(clamp01(Number(r.value) / 100)));
  return r;
}

function section(doc, label) {
  const s = make(doc, 'div', { class: 'panel-section' });
  if (label) s.appendChild(make(doc, 'h3', { class: 'panel-label', text: label }));
  return s;
}

function row(doc, ...children) {
  const r = make(doc, 'div', { class: 'panel-row' });
  for (const c of children) if (c) r.appendChild(c);
  return r;
}

/**
 * @param {object} [opts] see the module doc for the full contract
 */
export function createPanel(opts = {}) {
  const doc = opts.document ?? globalThis.document;
  const win = opts.window ?? globalThis.window;
  const store = opts.localStorage ?? globalThis.localStorage;
  const state = opts.state ?? liveState;
  const hooks = opts.hooks ?? {};
  const palettes = Array.isArray(opts.palettes) ? opts.palettes : [];
  const packs = Array.isArray(opts.packs) ? opts.packs : EMOJI_PACKS;
  const root = opts.el ?? doc.getElementById('panel');

  const call = (name, ...args) => {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try { fn(...args); } catch (err) { console.warn(`MASH: panel hook "${name}" threw`, err); }
  };

  /* ---------------------------------------------------------------- state + prefs ---------- */

  /* Values that are not part of the session state object (master's state.js has no mute/
   * volume/intensity fields) live here and travel through hooks + localStorage. */
  const ui = {
    muted: readPref(store, 'muted') === '1',
    volume: prefNumber(store, 'volume', 1),
    intensity: prefNumber(store, 'intensity', 1),
  };

  /* 'auto' = the OS reduced-motion preference started calm (go-wild pill visible);
   * 'manual' = a persisted/explicit choice (pill hidden); null = session-only change. */
  let calmOrigin = null;
  const storedCalm = readPref(store, 'calm');
  if (storedCalm !== undefined) {
    state.calm = storedCalm === '1';
    calmOrigin = 'manual';
  } else if (prefersReducedMotion(win)) {
    state.calm = true;
    calmOrigin = 'auto';
  }
  const storedPalette = Number.parseInt(readPref(store, 'palette') ?? '', 10);
  if (Number.isInteger(storedPalette) && storedPalette >= 0) state.palette = storedPalette;
  const storedPack = Number.parseInt(readPref(store, 'pack') ?? '', 10);
  if (Number.isInteger(storedPack) && storedPack >= 0) state.pack = storedPack;
  if ('muted' in state) state.muted = ui.muted;

  /* ---------------------------------------------------------------- DOM ------------------- */

  const focusables = [];

  const scrim = make(doc, 'div', { class: 'panel-scrim' });
  scrim.addEventListener('click', () => close());

  const card = make(doc, 'div', { class: 'panel-card' });

  /* Header: title + the big visible close button. */
  const head = make(doc, 'div', { class: 'panel-head' });
  head.appendChild(make(doc, 'h2', { class: 'panel-title', text: 'Grown-up panel' }));
  const closeBtn = button(doc, '✕', () => close(), { class: 'panel-btn panel-close', ariaLabel: 'Close panel' });
  head.appendChild(closeBtn);
  focusables.push(closeBtn);
  card.appendChild(head);

  /* Resume — the primary way back to the show. */
  const resumeBtn = button(doc, 'Resume', () => close(), { class: 'panel-btn panel-primary' });
  focusables.push(resumeBtn);
  card.appendChild(resumeBtn);

  /* Calm mode — the real toggle. role="switch" + aria-checked. */
  const calmBtn = button(doc, 'Calm mode', () => setCalm(!state.calm), { class: 'panel-btn panel-switch' });
  calmBtn.setAttribute('role', 'switch');
  calmBtn.setAttribute('aria-checked', 'false');
  focusables.push(calmBtn);
  const calmSection = section(doc, null);
  calmSection.appendChild(calmBtn);
  calmSection.appendChild(make(doc, 'p', {
    class: 'panel-note',
    text: 'No shakes or hard flashes, fewer particles, slower drift.',
  }));
  card.appendChild(calmSection);

  /* Sound: mute toggle + volume. */
  const muteBtn = button(doc, 'Sound', () => setMuted(!ui.muted), {});
  muteBtn.setAttribute('aria-pressed', 'true');
  focusables.push(muteBtn);
  const volumeRange = range(doc, 'Volume', ui.volume, (v) => setVolume(v));
  focusables.push(volumeRange);
  const soundSection = section(doc, 'Sound');
  soundSection.appendChild(row(doc, muteBtn, volumeRange));
  card.appendChild(soundSection);

  /* Palette picker — data injected (src/palette.js is not on master yet). */
  const paletteSection = section(doc, 'Palette');
  const paletteButtons = [];
  if (palettes.length === 0) {
    paletteSection.appendChild(make(doc, 'p', { class: 'panel-note', text: 'Palette picker loads with the show.' }));
  } else {
    const paletteRow = make(doc, 'div', { class: 'panel-row' });
    palettes.forEach((p, i) => {
      const b = button(doc, p.name ?? `Palette ${i + 1}`, () => setPalette(i), {});
      const stop = p.stops && p.stops[0];
      if (stop) {
        const swatch = make(doc, 'span', { class: 'swatch' });
        swatch.style.background = `hsl(${stop.h} ${stop.s}% ${stop.l}%)`;
        if (typeof b.prepend === 'function') b.prepend(swatch);
        else b.appendChild(swatch);
      }
      paletteRow.appendChild(b);
      paletteButtons.push(b);
      focusables.push(b);
    });
    paletteSection.appendChild(paletteRow);
  }
  card.appendChild(paletteSection);

  /* Emoji pack picker — EMOJI_PACKS from master; the shape fallback is never offered. */
  const packSection = section(doc, 'Emoji pack');
  const packButtons = [];
  const packRow = make(doc, 'div', { class: 'panel-row' });
  packs.forEach((p, i) => {
    const glyph = p.glyphs && p.glyphs[0] ? `${p.glyphs[0]} ` : '';
    const b = button(doc, `${glyph}${p.name ?? `Pack ${i + 1}`}`, () => setPack(i), {});
    packRow.appendChild(b);
    packButtons.push(b);
    focusables.push(b);
  });
  packSection.appendChild(packRow);
  card.appendChild(packSection);

  /* Intensity. */
  const intensityRange = range(doc, 'Intensity', ui.intensity, (v) => setIntensity(v));
  focusables.push(intensityRange);
  const intensitySection = section(doc, 'Intensity');
  intensitySection.appendChild(intensityRange);
  card.appendChild(intensitySection);

  /* Seed: display + "New show". */
  const seedValue = make(doc, 'span', { class: 'seed-value', text: String(state.seed) });
  const newShowBtn = button(doc, 'New show', () => newShow(), {});
  focusables.push(newShowBtn);
  const seedSection = section(doc, 'Seed');
  seedSection.appendChild(row(doc, seedValue, newShowBtn));
  card.appendChild(seedSection);

  /* Leave fullscreen + Reset. */
  const leaveFsBtn = button(doc, 'Leave full screen', () => leaveFullscreen(), {});
  focusables.push(leaveFsBtn);
  const resetBtn = button(doc, 'Reset', () => call('onReset'), {});
  focusables.push(resetBtn);
  card.appendChild(row(doc, leaveFsBtn, resetBtn));

  root.appendChild(scrim);
  root.appendChild(card);

  /* The one-tap "go wild" pill for the reduced-motion boot path — outside the dialog, so it
   * works without opening the panel. */
  const goWild = make(doc, 'button', { type: 'button', id: 'go-wild', class: 'go-wild', text: 'Go wild', hidden: '' });
  bigTouch(goWild);
  goWild.addEventListener('click', () => setCalm(false, { persist: false }));
  doc.body.appendChild(goWild);

  /* ---------------------------------------------------------------- actions --------------- */

  function setCalm(value, o = {}) {
    const next = !!value;
    state.calm = next;
    if (o.origin === 'auto') calmOrigin = 'auto';
    else if (o.persist === false) calmOrigin = null;
    else {
      calmOrigin = 'manual';
      writePref(store, 'calm', next ? '1' : '0');
    }
    call('onCalm', next);
    calmBtn.setAttribute('aria-checked', String(next));
    updateGoWild();
  }

  function setMuted(value) {
    ui.muted = !!value;
    if ('muted' in state) state.muted = ui.muted;
    writePref(store, 'muted', ui.muted ? '1' : '0');
    call('onMute', ui.muted);
    muteBtn.textContent = ui.muted ? 'Sound: off' : 'Sound: on';
    muteBtn.setAttribute('aria-pressed', String(!ui.muted));
  }

  function setVolume(v) {
    ui.volume = clamp01(v);
    writePref(store, 'volume', String(ui.volume));
    call('onVolume', ui.volume);
  }

  function setIntensity(v) {
    ui.intensity = clamp01(v);
    writePref(store, 'intensity', String(ui.intensity));
    call('onIntensity', ui.intensity);
  }

  function setPalette(i) {
    state.palette = i;
    writePref(store, 'palette', String(i));
    call('onPalette', i);
    paletteButtons.forEach((b, j) => b.setAttribute('aria-pressed', String(j === i)));
  }

  function setPack(i) {
    state.pack = i;
    writePref(store, 'pack', String(i));
    call('onPack', i);
    packButtons.forEach((b, j) => b.setAttribute('aria-pressed', String(j === i)));
  }

  function newShow() {
    const raw = typeof opts.newSeed === 'function' ? opts.newSeed() : Math.floor(Math.random() * 0x100000000);
    state.seed = Number.isFinite(raw) ? Math.floor(raw) >>> 0 : 0;
    seedValue.textContent = String(state.seed);
    call('onNewShow', state.seed);
  }

  function leaveFullscreen() {
    call('onLeaveFullscreen');
    try {
      const fs = doc.fullscreenElement || doc.webkitFullscreenElement;
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      if (fs && typeof exit === 'function') {
        const p = exit.call(doc);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch { /* unsupported or already out: fine */ }
  }

  function updateGoWild() {
    const show = !!state.calm && calmOrigin === 'auto';
    if (show) goWild.removeAttribute('hidden');
    else goWild.setAttribute('hidden', '');
  }

  /** Re-read state + prefs into the controls (the integrator calls this after reset/new show). */
  function sync() {
    seedValue.textContent = String(state.seed);
    calmBtn.setAttribute('aria-checked', String(!!state.calm));
    muteBtn.textContent = ui.muted ? 'Sound: off' : 'Sound: on';
    muteBtn.setAttribute('aria-pressed', String(!ui.muted));
    volumeRange.value = String(Math.round(ui.volume * 100));
    intensityRange.value = String(Math.round(ui.intensity * 100));
    paletteButtons.forEach((b, j) => b.setAttribute('aria-pressed', String(j === state.palette)));
    packButtons.forEach((b, j) => b.setAttribute('aria-pressed', String(j === state.pack)));
    updateGoWild();
  }

  /* ---------------------------------------------------------------- open / close ---------- */

  let restoreTo = null;

  function isOpen() { return root.getAttribute('hidden') === null; }

  function open() {
    if (isOpen()) return;
    restoreTo = doc.activeElement ?? null;
    root.removeAttribute('hidden');
    root.classList.add('open');
    sync();
    call('onOpen');
    call('setDamped', true);
    /* Focus the dialog itself (tabindex="-1"): screen readers announce name + role, and the
     * first Tab lands on the first control. */
    try { root.focus?.(); } catch { /* fine */ }
  }

  function close() {
    if (!isOpen()) return;
    root.setAttribute('hidden', '');
    root.classList.remove('open');
    call('setDamped', false);
    call('onClose');
    if (restoreTo && typeof restoreTo.focus === 'function') {
      try { restoreTo.focus(); } catch { /* fine */ }
    }
    restoreTo = null;
  }

  /* ---------------------------------------------------------------- modal behaviour ------ */

  root.addEventListener('keydown', (ev) => {
    /* Modal: the show's window-level listeners must not see keys typed inside the panel.
     * (Capture-phase listeners still see them — the integrator gates those on isOpen().) */
    ev.stopPropagation?.();
    if (ev.key === 'Escape') {
      ev.preventDefault?.();
      close();
      return;
    }
    if (ev.key === 'Tab' && focusables.length > 0) {
      const cur = focusables.indexOf(doc.activeElement);
      if (!ev.shiftKey && cur === focusables.length - 1) {
        ev.preventDefault?.();
        focusables[0].focus?.();
      } else if (ev.shiftKey && cur <= 0) {
        ev.preventDefault?.();
        focusables[focusables.length - 1].focus?.();
      }
      /* Otherwise native Tab order applies — every focusable lives inside the panel. */
    }
  });

  /* Taps inside the panel are panel interaction, not show input. */
  root.addEventListener('pointerdown', (ev) => { ev.stopPropagation?.(); });

  /* ---------------------------------------------------------------- boot ----------------- */

  /* The module guarantees its own a11y contract: idempotent with the index.html shell, and
   * correct even when the shell was hand-made or stub-generated without these attributes. */
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  if (!root.getAttribute('aria-label')) root.setAttribute('aria-label', 'Grown-up panel');
  if (root.getAttribute('tabindex') === null) root.setAttribute('tabindex', '-1');

  /* The panel starts closed even if the shell in index.html was hand-made without `hidden`. */
  root.setAttribute('hidden', '');
  sync();

  /* One sync point: the integrator's audio/model pick up the applied persisted values here. */
  call('onCalm', !!state.calm);
  call('onMute', ui.muted);
  call('onVolume', ui.volume);
  call('onIntensity', ui.intensity);

  return {
    el: root,
    open,
    close,
    isOpen,
    setCalm,
    sync,
    focusables,
    goWild,
  };
}
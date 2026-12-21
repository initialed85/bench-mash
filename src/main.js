/**
 * MASH — boot + the integrator.
 *
 * This file owns the whole show: boot, lifecycle, the rAF loop, and the wiring between the merged
 * modules — splash → input router → effect model → renderer → audio → parent panel. Everything
 * downstream (src/effects/**, src/render/**, src/audio/**, src/ui/**) is a pure or factory-built
 * module with its own tests; this file is the only place they meet, and the only place that is
 * allowed to know about the DOM, the clock and WebGL.
 *
 * The frame loop, in the order the module contracts pin it:
 *
 *   1. quality.sample(dt)          — frame time BEFORE the model, so liveCap/DPR see this frame
 *   2. input ticks                 — gamepad poll, hold emitters, attract, cascade, corner hold
 *   3. state.update(dt)            — hype decay + combo expiry (x8 while the panel damps the show)
 *   4. model.update(dt, t)         — drains queued inputs, integrates the pool
 *   5. emojiLayer.update(dt/1000)  — the emoji store integrates in seconds, not ms
 *   6. syncParticles + syncEmojiLayer + pushToGpu — compact to typed arrays, one upload
 *   7. camera / wash / flash / quality uniforms
 *   8. renderer.render
 *
 * Zero-allocation rule: the steady-state loop allocates nothing — every scratch object, typed
 * array and uniform target is hoisted to module scope. Input-driven paths (the router's per-event
 * objects, gamepad edges, hold ticks) allocate small plain objects at user-activity rates, which
 * is the router's own published contract; the hold emitter's per-tick event is pooled to keep the
 * one steady frame-loop allocation at zero.
 *
 * Coordinate spaces — read this before touching input handling:
 *   - the router normalises pointers to x/y in [0,1] with **y=0 at the TOP** (clientY/h);
 *   - the model and the renderer pin **y=0 at the BOTTOM** (render.test.mjs: y=0 lands at world
 *     -3, "bottom-left", under a y-up camera).
 *   The two disagree, and neither module may change (their tests pin both), so the flip happens
 *   exactly once, at each event source, before anything is pushed or forced.
 */
import * as THREE from '../vendor/three.module.min.js';
/* `onInput`/`update`/`reset` are exported *functions* taking the state object, not methods on it —
 * aliased here so the call sites read clearly and cannot be mistaken for `state.update(...)`. */
import { state, TUNING, onInput as onInputState, update as updateState } from './state.js';
import { createRng, resolveSeed } from './rng.js';
import { PALETTES, colorAt, swap as swapPalette } from './palette.js';
import { createModel, SPECTACLES } from './effects/model.js';
import { createEmojiLayer, registerEmojiEffects } from './effects/emoji.js';
import { EFFECT as FLASH_EFFECT } from './effects/flash.js';
import { EMOJI_PACKS, pickPackIndex, maybeSwapPack } from './effects/emoji-packs.js';
import { createParticleBuffers, syncParticles, syncEmojiLayer } from './render/particles.js';
import {
  buildSceneGraph, pushToGpu, applyQuality, worldWidthFor, WORLD_HEIGHT,
} from './render/three-scene.js';
import { buildEmojiAtlas } from './render/emoji-atlas.js';
import { createQuality } from './render/quality.js';
import { shakeOffset, warpStretch, zoomPulse } from './render/camera-fx.js';
import { createSynth, rumble, MASTER_CEILING } from './audio/synth.js';
import { createScheduler } from './audio/scheduler.js';
import { createRouter, normalisePinch } from './input/router.js';
import { createExitCombo, createHoldTrigger } from './input/exit-combo.js';
import { createPanel } from './ui/panel.js';
import { createSplash } from './ui/splash.js';
import { createToasts } from './ui/toasts.js';
import { createCornerExit } from './ui/corner.js';

/* -------------------------------------------------------------------------------------------- */
/* platform + clock + seed                                                                       */

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

/**
 * Seed precedence (ticket 7): ?seed=1234, then a bare #1234, then Date.now(). The same seed must
 * replay the same show — every randomness stream below is forked from this one number.
 */
function bootSeed() {
  let seed = null;
  try {
    /* Prefer window.location: it is the same object as the global `location` in a browser, but the
     * test stub only exposes it on `window`. Reading a missing global would silently fall through
     * to the clock and hide the ?seed= / #seed path from the tests. */
    const loc = (globalThis.window && globalThis.window.location) || globalThis.location || null;
    if (loc) {
      seed = resolveSeed(loc.search || '');
      if (seed === null || seed === undefined) seed = resolveSeed(loc.hash || '');
    }
  } catch { /* no location (tests): fall through to the clock */ }
  if (seed === null || seed === undefined || !Number.isFinite(seed)) seed = Date.now() >>> 0;
  return seed >>> 0;
}

/* -------------------------------------------------------------------------------------------- */
/* glue-level tuning (the numbers DESIGN.md leaves open, resolved here — noted on ticket 7)       */

/** Spectacles: every SPECTACLE_EVERY-th combo (TUNING: 8), but never more often than this —
 *  mashing at 8/s must not machine-gun the riser. */
const SPECTACLE_MIN_GAP_MS = 2500;
/** Hype/combo rise is throttled so a held drag or stick cannot inflate combo at pointer rate. */
const ON_INPUT_THROTTLE_MS = 55;
/** Held pointer/mouse: emitter starts after this delay, then fires at this interval. */
const HOLD_DELAY_MS = 250;
const HOLD_EMIT_INTERVAL_MS = 110;
/** Attract mode: autonomous bursts once the screen has been untouched this long… */
const ATTRACT_AFTER_MS = 2500;
/** …with this gap between them. Seeded on its own fork (DESIGN open question: free, so yes). */
const ATTRACT_GAP_MIN_MS = 3200;
const ATTRACT_GAP_MAX_MS = 6400;
/** Emoji per tap (registerEmojiEffects count), before quality/intensity scaling on spectacles. */
const EMOJI_PER_INPUT = 4;
/** Gamepad stick-hold emitter + trigger repeat rates. */
const STICK_EMIT_MS = 120;
const TRIGGER_REPEAT_MS = 250;
/** Pinch: re-measure at this rate; out beyond this ratio = big ring, in beyond = burst. */
const PINCH_THROTTLE_MS = 140;
const PINCH_OUT_RATIO = 1.15;
const PINCH_IN_RATIO = 0.87;
/** Panel open: hype decays x8, flashes off, volume ducks to <= 0.2 (of the 0.5 ceiling). */
const DAMP_DECAY_MUL = 8;
const DAMP_VOLUME_MAX = 0.4;
/** Fullscreen flash overlay: 60-120ms per DESIGN; attack is the first fifth of it. */
const FLASH_MS = 110;
/** Rainbow cascade: N staggered spawns while the palette steps through its hues. */
const CASCADE_STEPS = 9;
const CASCADE_STEP_MS = 150;
/** Escaped fullscreen dims the show briefly and toasts the hint (DESIGN "Exit and the panel"). */
const DIM_MS = 5000;

/* -------------------------------------------------------------------------------------------- */
/* state + hoisted scratch (the frame loop allocates nothing)                                    */

state.seed = bootSeed() >>> 0;
state.rng = createRng(state.seed);

const shakeOut = { x: 0, y: 0 };
const view = { worldWidth: WORLD_HEIGHT, worldHeight: WORLD_HEIGHT };
const viewSize = { width: 1, height: 1 };
const viewport = { width: 1, height: 1 };
const colourScratch = { h: 0, s: 0, l: 0 };
const syncOpts = { liveCap: 0, view, emojiKind: -1 };

let renderer = null;
let graph = null;
let atlas = null;
let atlasTexture = null;
let model = null;
let emojiLayer = null;

/* Session rng streams — rebuilt by buildShow() on every new show / reset. */
let showRng = null;
let modelRng = null;
let attractRng = null;
let spectacleRng = null;
let emojiRng = null;
let packRng = null;
let audioRng = null;

const buffers = createParticleBuffers();
const quality = createQuality({ devicePixelRatio: (globalThis.window && window.devicePixelRatio) || 1, state });

/* -------------------------------------------------------------------------------------------- */
/* renderer + scene graph (degrade, don't die)                                                   */

const canvas = document.getElementById('stage');
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,          /* additive particles hide aliasing; MSAA costs fill rate */
    alpha: false,
    powerPreference: 'high-performance',
  });
} catch (err) {
  /* No WebGL (old kiosk, blocked GPU, headless without swiftshader). Say so once and leave the
   * page alive rather than throwing out of the module — the smoke test asserts this exact warn
   * and that frames stays 0. */
  console.warn('MASH: WebGL unavailable, show cannot start:', err);
}

/* The emoji atlas bakes every pack's glyphs (plus the tofu-fallback shapes) into one canvas grid.
 * Built once per page load; a new show reseeds the layer but keeps the atlas (it is platform
 * data, not show data). If it throws, the layer runs with atlas=null (glyph 0) and the show
 * continues — emoji are the garnish, not the meal. */
try {
  atlas = buildEmojiAtlas({ document });
  atlasTexture = new THREE.CanvasTexture(atlas.canvas);
  /* The atlas canvas is y-down like the router; the shader flips v to match (see EMOJI_FRAG), so
   * the texture must NOT be flipped on upload — emoji-atlas.js documents this convention. */
  atlasTexture.flipY = false;
} catch (err) {
  console.warn('MASH: emoji atlas unavailable, emoji will be blank:', err);
  atlas = null;
  atlasTexture = null;
}

try {
  graph = buildSceneGraph({
    buffers,
    /* Seeded starfield (camera-fx prefers an injected fork; buildShow re-forks the same seed
     * later, so a replay draws the same sky). */
    rng: state.rng.fork('scene'),
    canvasFactory: (size) => {
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      return c;
    },
    atlasTexture,
    atlasGrid: atlas ? { cols: atlas.cols, rows: atlas.rows } : undefined,
  });
} catch (err) {
  console.warn('MASH: scene graph unavailable, show cannot start:', err);
}

/* Fallback chrome for the no-graph path (the heartbeat keeps running so "is it alive?" still has
 * an answer; the clear colour drifts with hype instead of drawing particles). */
const fallbackScene = new THREE.Scene();
const fallbackCamera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
fallbackCamera.position.set(0, 0, 6);
const clearColor = new THREE.Color();

/* -------------------------------------------------------------------------------------------- */
/* audio                                                                                         */

const synth = createSynth();
const scheduler = createScheduler({
  synth,
  getState: () => state,
  /* The scheduler wants a bare () => number; the seeded fork keeps note choice replayable. */
  rng: () => (audioRng ? audioRng.next() : Math.random()),
});

let audioUnlocked = false;
let userVolume = 1;      /* panel scale 0..1 */
let intensity = 1;       /* panel scale 0..1, scales spectacle magnitudes + emoji counts */
let damped = false;      /* panel open: hype x8 decay, no flashes, volume ducked */
let showStarted = false;

/**
 * Panel volume (0..1) -> synth master (0..MASTER_CEILING).
 *
 * Both modules share the `mash.v1.volume` pref key but on different scales: the panel writes
 * 0..1, while synth.setVolume clamps to 0..0.5 and persists its own value. Write the panel-scale
 * number straight back after setting, or every boot would read the synth's clamped value as the
 * slider position and the pref would drift down towards the ceiling.
 */
function applyVolume() {
  const capped = damped ? Math.min(userVolume, DAMP_VOLUME_MAX) : userVolume;
  synth.setVolume(capped * MASTER_CEILING);
  try {
    localStorage.setItem('mash.v1.volume', String(userVolume));
  } catch { /* private mode / quota: the in-session value still applies */ }
}

function toggleMute() {
  const muted = synth.toggleMute();
  state.muted = muted;
  toasts.show(muted ? 'Sound off' : 'Sound on');
  /* The panel's own mute button keeps `muted` private with no setter seam, so its label stays
   * stale until the panel is reopened (open() -> sync() re-reads it). Recorded as debt. */
}

/* -------------------------------------------------------------------------------------------- */
/* model + emoji layer (rebuilt per show so a new seed really is a new show)                     */

/**
 * Adapt ticket 4's layer-spawning function to the model's handler contract.
 *
 * registerEmojiEffects() registers a bare `(event) => layer.spawn(...)` function, but the model's
 * _spawnFor calls `handler.shape(state, rng, event, out)`. Emoji live in their own dense store
 * (src/effects/emoji.js), NOT in the model's pool, so the adapted handler spawns into the layer
 * and reports count 0 — the pool spawns nothing for this kind, and syncEmojiLayer() copies the
 * layer into the emoji mesh buffers every frame instead.
 */
export function adaptEmojiHandler(spawnFn) {
  return {
    kind: 'emoji',
    shape(stateArg, rng, event, out) {
      spawnFn(event);
      out.count = 0;   /* dense store, not the pool */
      out.life = 1;
      out.size = 0;
      out.drag = 1;
      out.gravity = 0;
      out.curl = 0;
      out.speed = 0;
      return out;
    },
    emit: null,
    maxPerEvent: 0,
  };
}

/**
 * Gate flashes while the panel damps the show. The model's governor still runs (it is the
 * photosensitivity enforcement point and must not move), but a damped show spawns no flash
 * particles at all — "opening damps the show" per the ticket. Re-registering the kind through
 * the public registerEffect() seam keeps model.js untouched.
 */
function gateFlashes(m) {
  m.registerEffect('flash', {
    kind: 'flash',
    shape(st, rng, event, out) {
      if (damped) {
        out.count = 0;
        out.life = 1;
        out.size = 0;
        out.drag = 1;
        out.gravity = 0;
        out.curl = 0;
        out.speed = 0;
        return out;
      }
      return FLASH_EFFECT.shape(st, rng, event, out);
    },
    emit: FLASH_EFFECT.emit,
    maxPerEvent: FLASH_EFFECT.maxPerEvent,
  });
}

function readPrefInt(name) {
  try {
    const v = globalThis.localStorage ? localStorage.getItem(`mash.v1.${name}`) : null;
    if (v === null || v === undefined) return null;
    const n = Number.parseInt(v, 10);
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * (Re)build the show for `seed`: fresh rng forks, a fresh model, a fresh emoji layer, and the
 * effect registrations the model does not do itself (built-in kinds are auto-registered by
 * createModel; emoji + the flash gate are not). Called at boot, on "New show", and on "Reset"
 * (same seed -> the same show replays, which is what the rng contract promises).
 */
function buildShow(seed) {
  state.seed = seed >>> 0;
  showRng = createRng(state.seed);
  modelRng = showRng.fork('model');
  attractRng = showRng.fork('attract');
  spectacleRng = showRng.fork('spectacle');
  emojiRng = showRng.fork('emoji');
  packRng = showRng.fork('pack');
  audioRng = showRng.fork('audio');
  state.rng = showRng;

  model = createModel(state, modelRng);
  gateFlashes(model);

  /* Pack: a persisted panel choice wins; a fresh session picks one at random (the layer's own
   * contract). state.pack is synced to the layer so the panel's pressed state matches what is
   * actually on screen. */
  const packPref = readPrefInt('pack');
  const packIndex = packPref !== null ? packPref : pickPackIndex(showRng.fork('packBoot'));
  emojiLayer = createEmojiLayer({ rng: emojiRng, atlas, packIndex });
  state.pack = emojiLayer.packIndex;

  /* The tested seam (ticket 4) registers a bare function; wrap the registrar so it lands in the
   * model's handler table in the shape _spawnFor expects. */
  registerEmojiEffects(
    (kind, fn) => model.registerEffect(kind, adaptEmojiHandler(fn)),
    emojiLayer,
    { count: EMOJI_PER_INPUT },
  );

  syncOpts.emojiKind = model.kindNames.indexOf('emoji');

  lastBigCombo = 0;
  lastSpectacleAt = -1e9;
  lastOnInputAt = 0;
  recentSpectacles[0] = -1;
  recentSpectacles[1] = -1;
  cascade.active = false;
  attract.nextAt = 0;
}

/* -------------------------------------------------------------------------------------------- */
/* palette: saturation escalation + the wash                                                     */

/**
 * "Mashing escalates ... palette saturation" (DESIGN). The model resolves colours from
 * `state.paletteObj`, so the glue precomputes a hotter variant of every palette (stops' saturation
 * pulled 40% towards 100) and swaps between the two with hysteresis — no per-frame allocation,
 * no flicker at the boundary, and the panel's picker keeps working because it writes the index.
 */
function saturatePalette(pal, amount) {
  const stops = pal.stops.map((s) => ({
    h: s.h,
    s: Math.min(100, s.s + (100 - s.s) * amount),
    l: s.l,
  }));
  return Object.freeze({ id: `${pal.id}-hot`, name: pal.name, stops: Object.freeze(stops) });
}
const HOT_PALETTES = PALETTES.map((p) => saturatePalette(p, 0.4));

function syncPaletteObj() {
  const n = PALETTES.length;
  const idx = ((state.palette % n) + n) % n;
  if (state.hype > 0.66) state.paletteObj = HOT_PALETTES[idx];
  else if (state.hype < 0.5 || !state.paletteObj) state.paletteObj = PALETTES[idx];
  /* between 0.5 and 0.66: keep the current variant (hysteresis) */
}

/* -------------------------------------------------------------------------------------------- */
/* UI: toasts, panel, corner exit, exit combo, hold trigger, splash                              */

const toasts = createToasts({});

const exitCombo = createExitCombo({
  sequence: TUNING.EXIT_SEQUENCE,
  gapMs: TUNING.EXIT_GAP_MS,
  onOpen: () => openPanel(),
});
const holdTrigger = createHoldTrigger({ holdMs: TUNING.EXIT_HOLD_MS });

let cornerHeld = false;
let cornerHoldStart = 0;
let padStartHeld = false;

const corner = createCornerExit({
  document,
  window,
  hintAfterMs: 60000,
  onHoldStart: () => {
    cornerHeld = true;
    cornerHoldStart = now();
  },
  onHoldEnd: () => {
    cornerHeld = false;
  },
});

const panel = createPanel({
  document,
  window,
  localStorage: globalThis.localStorage,
  state,
  palettes: PALETTES,
  packs: EMOJI_PACKS,
  hooks: {
    setDamped(on) {
      damped = !!on;
      applyVolume();
    },
    onOpen() {
      /* A stale combo or half-finished hold must not leak into the panel session. */
      exitCombo.reset();
      holdTrigger.reset();
      holdsClear();
      pinchPrev = 0;
    },
    onClose() {
      exitCombo.reset();
      holdTrigger.reset();
    },
    onCalm() {
      /* The model (shake/flash), camera and wash all read state.calm directly — nothing to latch. */
    },
    onMute(muted) {
      synth.setMuted(muted);
      state.muted = muted;
    },
    onVolume(v01) {
      userVolume = v01 < 0 ? 0 : v01 > 1 ? 1 : v01;
      applyVolume();
    },
    onIntensity(v01) {
      intensity = v01 < 0 ? 0 : v01 > 1 ? 1 : v01;
    },
    onPalette() {
      syncPaletteObj();
    },
    onPack(i) {
      if (emojiLayer) emojiLayer.swapPack(i);
    },
    onNewShow(newSeed) {
      newShow(newSeed);
    },
    onReset() {
      resetShow();
    },
    onLeaveFullscreen() {
      /* The browser has already exited; the fullscreenchange listener toasts the hint. */
    },
  },
});

const splash = createSplash({
  document,
  window,
  onGesture: () => {
    showStarted = true;
    /* corner.js contract: start() when the show starts (arms the 60s exit hint). */
    corner.start();
    if (!audioUnlocked) {
      audioUnlocked = synth.unlock();
      if (audioUnlocked) {
        scheduler.start();
        /* unlock() seeds master gain from the synth's internal volume; re-apply the panel's. */
        applyVolume();
      } else {
        console.warn('MASH: WebAudio unavailable, show runs silent');
      }
    }
  },
});

function openPanel() {
  if (panel.isOpen()) return;
  panel.open();
}

function newShow(seed) {
  buildShow(seed);
  state.hype = 0;
  state.combo = 0;
  state.idleMs = 0;
  syncPaletteObj();
  toasts.show(`New show #${state.seed}`);
  panel.sync();
}

function resetShow() {
  /* Same seed: the rng contract promises the same show replays. Calm/palette/pack/muted are user
   * settings, not show state, so they survive. */
  buildShow(state.seed);
  state.hype = 0;
  state.combo = 0;
  state.idleMs = 0;
  syncPaletteObj();
  toasts.show('Show reset');
  panel.sync();
}

/* -------------------------------------------------------------------------------------------- */
/* input: router, keys, pointers, pinch, hold emitters, gamepad                                  */

const router = createRouter({
  onEvent(e) {
    /* The panel traps its own keys/pointers (and stops propagation), but gate defensively: the
     * show must not react to anything typed or tapped inside the parent panel. */
    if (panel.isOpen()) return;
    if (e.type === 'key') onShowKey(e);
    else onShowPointer(e);
  },
});

/**
 * The one pipeline every deliberate input goes through: hype/combo rise (throttled), the pitched
 * blip, and the enqueue into the model. `e` must already be in MODEL space (y=0 bottom).
 * No awaits, no scene construction — one-frame latency means the handlers only enqueue.
 */
function showInput(e, t) {
  if (t - lastOnInputAt >= ON_INPUT_THROTTLE_MS) {
    lastOnInputAt = t;
    onInputState(state, e.strength);
    checkBigEvent(t);
  }
  synth.blip(state.combo);
  /* The model is only null through the setModel debug seam; an event arriving in that window must
   * not throw out of the handler. */
  if (model) model.push(e);
}

function onShowKey(e) {
  /* Structural keys (Escape, Tab, arrows...) spawn nothing and must not break the exit combo —
   * exit-combo.js "ignores" them; the cleanest reading of that is: don't feed them at all. */
  if (e.structural) return;

  const wasInFlight = exitCombo.inFlight;
  const result = exitCombo.feed(e.key, e.t);
  if (result === 'open') return; /* the onOpen hook already opened the panel */

  /* M alone (no combo in flight, panel closed) = mute toggle. It also seeds the combo, which is
   * exactly what "M-A-S-H typed" means: the first M does double duty. */
  if (e.key === 'm' && !wasInFlight) toggleMute();

  if (e.strength > 0) showInput(e, e.t);
}

function onShowPointer(e) {
  /* Router space (y=0 top) -> model space (y=0 bottom). Once, here — see the header. */
  e.y = 1 - e.y;

  if (e.kind === 'down') {
    holdAdd(e.id, e.x, e.y, e.t);
    showInput(e, e.t);                       /* burst on down (chooser picks the kind) */
  } else if (e.kind === 'up') {
    holdRemove(e.id);
    /* "bigger ring on release" — forced straight past the chooser (event-driven, not per-frame). */
    model.force('ring', { x: e.x, y: e.y }, e.t);
  } else if (e.kind === 'drag') {
    holdMove(e.id, e.x, e.y);
    showInput(e, e.t);                       /* continuous emitter + ribbon trail */
  } else if (e.kind === 'move') {
    holdMove(e.id, e.x, e.y);
    /* "sparkle trail while held hype is high" — a bare hover only reacts when the show is hot. */
    if (state.hype > 0.45) model.push(e);
  }

  /* Parallax camera lean target (lerped in the frame loop). */
  leanTargetX = (e.x - 0.5) * 0.3;
  leanTargetY = (e.y - 0.5) * 0.18;

  tickPinch(e.t);
}

window.addEventListener('keydown', (ev) => {
  if (ev.repeat) return;                     /* holding a key is not mashing */
  if (panel.isOpen()) return;
  router.handle('key', ev, now(), viewport);
});

window.addEventListener('pointerdown', (ev) => {
  router.handle('pointer', pointerProxy(ev), now(), viewport);
}, { passive: true });
window.addEventListener('pointermove', (ev) => {
  router.handle('pointer', pointerProxy(ev), now(), viewport);
}, { passive: true });
window.addEventListener('pointerup', (ev) => {
  router.handle('pointer', pointerProxy(ev), now(), viewport);
}, { passive: true });
window.addEventListener('pointercancel', (ev) => {
  router.handle('pointer', pointerProxy(ev), now(), viewport);
}, { passive: true });

/** The router reads evt.x/evt.y in pixels; real events carry clientX/clientY. */
function pointerProxy(ev) {
  return {
    x: ev.clientX,
    y: ev.clientY,
    pointerId: ev.pointerId,
    pressure: ev.pressure,
    type: ev.type,
  };
}

/* ---- hold emitters (fixed slot pool: the frame loop must not allocate) ---------------------- */

const HOLD_SLOTS = 8;
const holdSlots = [];
for (let i = 0; i < HOLD_SLOTS; i++) holdSlots.push({ active: false, id: -1, x: 0.5, y: 0.5, nextAt: 0 });

/* Pooled hold-emitter events: round-robin so two slots firing in the same frame get distinct
 * objects; the model drains `pending` every frame, so reuse across frames is safe. */
/* One pooled event per hold slot: at most HOLD_SLOTS can fire in a frame, so a smaller pool would
 * alias two same-frame emissions onto one object. */
const HOLD_POOL = HOLD_SLOTS;
const holdEvents = [];
for (let i = 0; i < HOLD_POOL; i++) holdEvents.push({ kind: 'ribbon', x: 0.5, y: 0.5, t: 0, strength: 0.7 });
let holdEventIdx = 0;

function holdAdd(id, x, y, t) {
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (h.active && h.id === id) { h.x = x; h.y = y; return; }
  }
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (!h.active) { h.active = true; h.id = id; h.x = x; h.y = y; h.nextAt = t + HOLD_DELAY_MS; return; }
  }
}

function holdMove(id, x, y) {
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (h.active && h.id === id) { h.x = x; h.y = y; return; }
  }
}

function holdRemove(id) {
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (h.active && h.id === id) { h.active = false; h.id = -1; return; }
  }
}

function holdsClear() {
  for (let i = 0; i < HOLD_SLOTS; i++) { holdSlots[i].active = false; holdSlots[i].id = -1; }
  pinchPrev = 0;
}

function tickHolds(t) {
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (!h.active || t < h.nextAt) continue;
    h.nextAt = t + HOLD_EMIT_INTERVAL_MS;
    /* Sustained emitter: a ribbon stream while a finger/mouse stays down. No blip and no combo
     * rise per tick — holding is not mashing; hype decays during the hold, the stream thins, and
     * "idle relaxes but never goes dead" still holds via attract mode. */
    const e = holdEvents[holdEventIdx];
    holdEventIdx = (holdEventIdx + 1) % HOLD_POOL;
    e.x = h.x;
    e.y = h.y;
    e.t = t;
    model.push(e);
  }
}

/* ---- pinch (two-finger: out = big ring, in = bloom collapse) -------------------------------- */

let pinchPrev = 0;
let pinchAt = 0;

function tickPinch(t) {
  let a = -1;
  let b = -1;
  let count = 0;
  for (let i = 0; i < HOLD_SLOTS; i++) {
    const h = holdSlots[i];
    if (!h.active) continue;
    if (count === 0) a = i;
    else if (count === 1) b = i;
    count++;
    if (count >= 2) break;
  }
  if (count < 2) { pinchPrev = 0; return; }

  const ha = holdSlots[a];
  const hb = holdSlots[b];
  const dist = Math.hypot(ha.x - hb.x, ha.y - hb.y);
  if (t - pinchAt < PINCH_THROTTLE_MS) return;

  const e = normalisePinch(pinchPrev || dist, dist, t);
  pinchAt = t;
  pinchPrev = dist;
  if (!e) return;

  const mx = (ha.x + hb.x) * 0.5;
  const my = (ha.y + hb.y) * 0.5;
  if (e.ratio > PINCH_OUT_RATIO) {
    model.force('ring', { x: mx, y: my }, t);      /* pinch-out: a big ring */
  } else if (e.ratio < PINCH_IN_RATIO) {
    model.force('burst', { x: mx, y: my }, t);     /* pinch-in: the bloom collapses */
  }
}

/* ---- gamepad -------------------------------------------------------------------------------- */

/* getGamepads() allocates; only poll once a pad has actually been seen (gamepadconnected), so a
 * touch-only tablet pays nothing in the loop. */
let padsSeen = false;
const padPrev = new Uint8Array(17);   /* button pressed flags + trigger values, first pad only */
let padStickAt = 0;
let padTrigAt = 0;

window.addEventListener('gamepadconnected', () => { padsSeen = true; });
window.addEventListener('gamepaddisconnected', () => { padsSeen = false; padStartHeld = false; });

function pollGamepads(t) {
  if (!padsSeen || !globalThis.navigator || !navigator.getGamepads) return;
  const pads = navigator.getGamepads();
  if (!pads) return;
  let gp = null;
  for (let i = 0; i < pads.length; i++) {
    if (pads[i] && pads[i].connected) { gp = pads[i]; break; }
  }
  if (!gp) { padStartHeld = false; return; }

  const buttons = gp.buttons || [];
  const open = panel.isOpen();

  /* B (button 1) edge closes the panel — the only gamepad input that matters while it is open
   * (panel.js: "GAMEPAD B is the integrator's job"). */
  const bNow = buttons[1] && buttons[1].pressed ? 1 : 0;
  if (bNow && !padPrev[1] && open) panel.close();
  padPrev[1] = bNow;
  if (open) return;

  /* Start (9) held = the gamepad path into the exit combo; shares holdTrigger with the corner. */
  padStartHeld = !!(buttons[9] && buttons[9].pressed);

  /* Face/shoulder buttons: press EDGES only (a held button is not mashing). */
  for (let i = 0; i < 6; i++) {
    if (i === 1 || i === 9) continue;
    const b = buttons[i];
    const pressed = b && (b.pressed || b.value > 0.5) ? 1 : 0;
    if (pressed && !padPrev[i]) {
      const e = { type: 'button', kind: 'button', x: 0.5, y: 0.5, button: i, strength: 1, t };
      showInput(e, t);
      /* Per-button timbre (DESIGN: "each button its own timbre so mashers hear variety").
       * A (0) already got the combo blip from showInput; the rest layer their own voice. */
      if (i === 2) synth.snare();
      else if (i === 3) synth.hat();
      else if (i === 4) synth.kick();
      else if (i === 5) synth.note(660);
    }
    padPrev[i] = pressed;
  }

  /* Triggers (6/7): rising edge, then a throttled repeat while held — big burst + rumble. */
  for (let i = 6; i <= 7; i++) {
    const b = buttons[i];
    const v = b ? (b.value || (b.pressed ? 1 : 0)) : 0;
    const wasHeld = padPrev[i] > 127;
    const held = v > 0.5;
    padPrev[i] = Math.round(v * 255);
    if (held && (!wasHeld || t - padTrigAt >= TRIGGER_REPEAT_MS)) {
      padTrigAt = t;
      model.force('burst', { x: 0.5, y: 0.5 }, t);
      shakeBoost = Math.min(1, shakeBoost + 0.5);   /* "extra shake" */
      rumble({ duration: 120, strong: 0.6, weak: 0.4 });
      synth.kick();
    }
  }

  /* Stick hold: a throttled emitter aimed along the stick (model space: stick-down = screen-down,
   * and model y=0 is the bottom, hence 0.5 - dy*0.25). */
  const axes = gp.axes || [];
  const lx = axes[0] || 0;
  const ly = axes[1] || 0;
  const mag = Math.hypot(lx, ly);
  if (mag > 0.2 && t - padStickAt >= STICK_EMIT_MS) {
    padStickAt = t;
    const e = {
      type: 'stick', kind: 'stick',
      x: 0.5 + (lx / Math.max(mag, 1e-6)) * 0.25,
      y: 0.5 - (ly / Math.max(mag, 1e-6)) * 0.25,
      strength: Math.min(1, mag),
      t,
    };
    showInput(e, t);
  }
}

/* -------------------------------------------------------------------------------------------- */
/* big events: the spectacle director                                                            */

/* The model's five spectacle names + the audio-led sixth the ticket lists ("audio riser + chord"
 * is synth.bigEvent(), which every spectacle also gets as its sound). */
const SPECTACLE_NAMES = Object.freeze([...SPECTACLES, 'riser']);
const SPECTACLE_WEIGHTS = Object.freeze([3, 3, 2, 3, 2, 2]);
const recentSpectacles = [-1, -1];   /* last two picks — never repeat the immediately previous one */

let lastBigCombo = 0;
let lastSpectacleAt = -1e9;
let lastOnInputAt = 0;
let lastBigAt = -1e9;
let shakeBoost = 0;
let warpBoost = 0;
let leanTargetX = 0;
let leanTargetY = 0;
let leanX = 0;
let leanY = 0;

/**
 * Weighted-random spectacle pick, excluding the immediately previous one. Exported for the
 * integration tests (it is the only genuinely new pure logic in this file).
 */
/* Hype tilts the director toward the louder spectacles (mirroring the model's own chooseSpectacle
 * bias); the quieter ones keep their base weight so a calm show still gets variety. */
function spectacleWeight(i, hype) {
  const n = SPECTACLE_NAMES[i];
  const loud = n === 'emojiStorm' || n === 'megaRing' || n === 'warpSurge';
  return SPECTACLE_WEIGHTS[i] * (loud ? 1 + hype * 0.6 : 1);
}

export function pickSpectacle(rng, hype, recent) {
  const names = SPECTACLE_NAMES;
  const h = hype < 0 ? 0 : hype > 1 ? 1 : hype;
  let total = 0;
  for (let i = 0; i < names.length; i++) {
    if (recent && recent.length > 0 && i === recent[0]) continue;
    total += spectacleWeight(i, h);
  }
  if (total <= 0) return 0;
  let r = rng.next() * total;
  for (let i = 0; i < names.length; i++) {
    if (recent && recent.length > 0 && i === recent[0]) continue;
    r -= spectacleWeight(i, h);
    if (r <= 0) return i;
  }
  return names.length - 1;
}

/**
 * Swap the emoji pack on a palette-swap spectacle. maybeSwapPack() returns null when its chance
 * (or its rejection sampling) declines, and layer.swapPack(null) coerces to pack 0 through its
 * Number.isInteger guard — silently resetting the animals, the exact glitch this swap exists to
 * avoid. Only swap on a real integer. Exported so the regression test can drive the seam.
 */
export function swapPackSafely(layer, rng, chance) {
  const next = maybeSwapPack(rng, layer.packIndex, chance);
  if (next !== null) layer.swapPack(next);
  return next;
}

function checkBigEvent(t) {
  if (state.combo <= 0) { lastBigCombo = 0; return; }
  if (state.combo < lastBigCombo * TUNING.SPECTACLE_EVERY) lastBigCombo = 0;  /* combo reset */
  const multiples = Math.floor(state.combo / TUNING.SPECTACLE_EVERY);
  if (multiples <= lastBigCombo) return;
  lastBigCombo = multiples;
  /* Min gap: mashing must not machine-gun the riser (tuned by feel; noted on ticket 7). */
  if (t - lastSpectacleAt < SPECTACLE_MIN_GAP_MS) return;
  fireSpectacle(t);
}

function fireSpectacle(t) {
  const idx = pickSpectacle(spectacleRng, state.hype, recentSpectacles);
  recentSpectacles[0] = recentSpectacles[1];
  recentSpectacles[1] = idx;
  lastBigAt = t;
  lastSpectacleAt = t;

  /* Every big event carries the DESIGN "spectacle: audio riser + chord" and rumbles every
   * connected pad (the try/catch lives inside rumble()). */
  synth.bigEvent();
  rumble({ duration: 350, strong: 0.7, weak: 0.5 });

  switch (SPECTACLE_NAMES[idx]) {
    case 'emojiStorm': {
      const count = Math.max(8, Math.round((26 + state.hype * 40) * (0.5 + state.quality * 0.5) * intensity));
      emojiLayer.spawn({ x: 0.5, y: 0.55, count });
      model.force('burst', { x: 0.5, y: 0.55 }, t);
      break;
    }
    case 'rainbowCascade':
      startCascade(t);
      break;
    case 'paletteSwap': {
      const next = swapPalette(spectacleRng, state.paletteObj || PALETTES[0]);
      const idx2 = PALETTES.indexOf(next);
      if (idx2 >= 0) state.palette = idx2;
      syncPaletteObj();
      /* The pack swaps with it — a new palette with the same animals would read as a glitch.
       * swapPackSafely declines cleanly when maybeSwapPack() returns null (see its docstring). */
      swapPackSafely(emojiLayer, packRng, 0.6);
      model.force('ring', { x: 0.5, y: 0.5 }, t);
      break;
    }
    case 'megaRing':
      /* Two forced rings at centre: different rng draws -> different speeds/sizes -> one screen-
       * filling wave. The flash overlay pulse goes through the model's own governor. */
      model.force('ring', { x: 0.5, y: 0.5 }, t);
      model.force('ring', { x: 0.5, y: 0.5 }, t);
      requestFlash(t, 0.5);
      break;
    case 'warpSurge':
      model.force('warp', { x: 0.5, y: 0.5 }, t);
      warpBoost = 0.55;
      rumble({ duration: 500, strong: 0.9, weak: 0.6 });
      break;
    case 'riser':
      requestFlash(t, 0.6);
      model.force('burst', { x: 0.5, y: 0.6 }, t);
      break;
    default:
      break;
  }
}

/* ---- rainbow cascade: staggered spawns while the palette steps through its hues ------------- */

const cascade = { active: false, nextAt: 0, remaining: 0 };

function startCascade(t) {
  cascade.active = true;
  cascade.nextAt = t;
  cascade.remaining = CASCADE_STEPS;
}

function tickCascade(t) {
  /* Paused while the panel damps the show: an in-flight cascade finishes on resume rather than
   * raining rings behind the panel. */
  if (damped) return;
  if (!cascade.active) return;
  if (t < cascade.nextAt) return;
  cascade.nextAt = t + CASCADE_STEP_MS;
  cascade.remaining--;
  /* Stepping the palette index is what makes it a *rainbow*: each forced spawn resolves its
   * colour from the new palette, so the stream cycles hues. Session-only — the panel's pressed
   * state re-syncs on next open(). */
  state.palette = (state.palette + 1) % PALETTES.length;
  syncPaletteObj();
  const x = 0.2 + showRng.next() * 0.6;
  const y = 0.2 + showRng.next() * 0.6;
  model.force(cascade.remaining % 2 === 0 ? 'ring' : 'burst', { x, y }, t);
  if (cascade.remaining <= 0) cascade.active = false;
}

/* ---- flash overlay (governor-gated; the photosensitivity cap is not negotiable) ------------- */

let flashStart = 0;
let flashUntil = 0;
let flashPeak = 0;

function requestFlash(t, peak) {
  if (!graph) return;
  const gov = model && model.governor;
  if (!gov || typeof gov.allow !== 'function') return;
  /* The SAME allow()/clampLuma() the flash kind goes through — spectacle flashes obey the <=3/s
   * count cap, the min gap, and the luma cap like every other flash. */
  if (!gov.allow(t, state)) return;
  flashStart = t;
  flashUntil = t + FLASH_MS;
  flashPeak = typeof gov.clampLuma === 'function' ? gov.clampLuma(peak) : Math.min(peak, TUNING.FLASH_LUMA_CAP);
  graph.flash.visible = true;
}

function tickFlash(t) {
  if (!graph || !graph.flash.visible) return;
  if (t >= flashUntil) {
    graph.flash.visible = false;
    graph.flashMat.opacity = 0;
    return;
  }
  const k = (t - flashStart) / Math.max(1, flashUntil - flashStart);
  const attack = k < 0.2 ? k / 0.2 : 1;
  graph.flashMat.opacity = flashPeak * attack * (1 - k);
}

/* -------------------------------------------------------------------------------------------- */
/* attract mode — the screen is never static when untouched                                      */

const attract = { nextAt: 0 };

function tickAttract(t) {
  if (damped || panel.isOpen()) return;
  if (state.idleMs < ATTRACT_AFTER_MS) return;
  if (t < attract.nextAt) return;
  attract.nextAt = t + attractRng.range(ATTRACT_GAP_MIN_MS, ATTRACT_GAP_MAX_MS);
  const x = 0.15 + attractRng.next() * 0.7;
  const y = 0.15 + attractRng.next() * 0.7;
  /* Seeded on its own fork (showRng.fork('attract')) — DESIGN's open question, resolved in
   * ticket 7: it costs nothing, so yes, seedable. No state.onInput: attract is ambient, it must
   * not inflate combo or hype. */
  model.push({ kind: attractRng.pick(['burst', 'ring', 'ribbon']), x, y, t, strength: 0.5 });
  if (attractRng.chance(0.25)) {
    emojiLayer.spawn({ x, y, count: 2 + Math.round(state.quality * 4) });
  }
}

/* -------------------------------------------------------------------------------------------- */
/* corner hold + exit triggers (per-frame tick)                                                  */

function tickCorner(t) {
  /* One hold trigger serves both paths: corner touch-hold and gamepad Start hold. */
  if (holdTrigger.update(t, corner.holding || padStartHeld)) {
    openPanel();
    holdTrigger.reset();
  }
  if (corner.holding) {
    const p = (t - cornerHoldStart) / TUNING.EXIT_HOLD_MS;
    corner.setHoldProgress(p < 0 ? 0 : p > 1 ? 1 : p);
  }
}

/* -------------------------------------------------------------------------------------------- */
/* the frame loop                                                                                */

let frames = 0;
let running = false;
let last = 0;
let rafId = 0;
let lastQuality = -1;
let lastDpr = -1;
let dimUntil = 0;

function frame(nowMs) {
  if (!running) return;
  rafId = window.requestAnimationFrame(frame);

  /* `last` is 0 on the first frame after a start/resume, which would make dt the whole uptime.
   * Clamp here rather than in the governor so every consumer sees the same bounded dt. */
  const dtMs = last ? Math.min(nowMs - last, 100) : 16.7;
  last = nowMs;
  const t = nowMs;

  /* 1. Frame time BEFORE the model: liveCap and the DPR clamp reflect *this* frame. */
  quality.sample(dtMs);

  /* 2. Input-side ticks (all enqueue; nothing here awaits or builds a scene). The model is only
   *    null through the setModel debug seam, so skip the enqueueing ticks in that case. */
  if (model) {
    pollGamepads(t);
    tickHolds(t);
    tickAttract(t);
    tickCascade(t);
  }
  tickCorner(t);

  /* 3. Hype decay + combo expiry. Damped (panel open): x8, so the show settles while the parent
   *    is in it. A hidden tab never reaches here — decay is paused, not accelerated (a returning
   *    child is not punished). */
  updateState(state, damped ? dtMs * DAMP_DECAY_MUL : dtMs);

  /* 4/5. Simulate. */
  if (model) model.update(dtMs, t);
  if (emojiLayer) emojiLayer.update(dtMs / 1000);   /* the layer integrates in seconds */

  /* 6. Compact -> GPU. syncParticles first (it owns counts.particles), then the emoji layer
   *    (it owns counts.emoji for this show). */
  if (graph && model) {
    syncOpts.liveCap = model.liveCap;
    const counts = syncParticles(model, buffers, syncOpts);
    if (emojiLayer) syncEmojiLayer(emojiLayer, buffers, view);
    pushToGpu(graph, counts);
  }

  if (graph) {
    /* 7. Camera: shake (zero in calm — camera-fx owns that), parallax lean, big-event zoom punch. */
    shakeOffset(state, t, shakeOut);
    const shakeMul = 1 + shakeBoost;
    shakeBoost *= Math.exp(-dtMs / 250);
    if (shakeBoost < 0.01) shakeBoost = 0;
    const leanK = Math.min(1, dtMs * 0.004);
    leanX += (leanTargetX - leanX) * leanK;
    leanY += (leanTargetY - leanY) * leanK;
    const cam = graph.camera;
    cam.position.x = shakeOut.x * shakeMul + leanX;
    cam.position.y = shakeOut.y * shakeMul + leanY;
    cam.fov = 60 * zoomPulse(state, t - lastBigAt);
    cam.updateProjectionMatrix();

    /* Warp: starfield stretch scales with hype (camera-fx's pure function) + the warpSurge boost. */
    warpBoost *= Math.exp(-dtMs / 600);
    if (warpBoost < 0.01) warpBoost = 0;
    graph.stars.scale.setScalar(1 + warpStretch(state.hype) * 0.35 + warpBoost);

    /* Wash: hue drifts along the live palette; hype drives brightness (dimmed in calm, and
     * briefly after escaping fullscreen). */
    syncPaletteObj();
    const pal = state.paletteObj || PALETTES[0];
    colorAt(pal, t, 0, colourScratch);
    graph.washMat.uniforms.uHue.value = colourScratch.h / 360;
    const dim = t < dimUntil ? 0.55 : 1;
    graph.washMat.uniforms.uHype.value = (state.calm ? state.hype * 0.35 : state.hype) * dim;

    tickFlash(t);

    /* Quality -> renderer: only when the values actually moved (setPixelRatio reallocates). */
    if (quality.quality !== lastQuality || quality.dpr !== lastDpr) {
      applyQuality(graph, renderer, quality.quality, quality.dpr, viewSize);
      lastQuality = quality.quality;
      lastDpr = quality.dpr;
    }

    renderer.render(graph.scene, cam);
  } else if (renderer) {
    /* Degrade, don't die: keep the heartbeat alive with a drifting clear colour. */
    const tSec = t / 1000;
    clearColor.setHSL((tSec * 0.02) % 1, 0.55, 0.06 + state.hype * 0.04, THREE.SRGBColorSpace);
    renderer.setClearColor(clearColor, 1);
    renderer.render(fallbackScene, fallbackCamera);
  }

  frames++;
}

function start() {
  if (running || !renderer) return;
  running = true;
  last = 0;
  rafId = window.requestAnimationFrame(frame);
}

/**
 * Hidden tab / lost focus: stop rendering, suspend audio, stop the scheduler, disarm the corner
 * hint, drop held pointers. Hype decay is paused by construction (state.update never runs) — a
 * returning child is not punished.
 */
function pauseShow() {
  if (!running) return;
  running = false;
  if (rafId && window.cancelAnimationFrame) window.cancelAnimationFrame(rafId);
  rafId = 0;
  synth.suspend();
  scheduler.stop();
  corner.stop();
  holdsClear();
}

/** Back to focus: resume without a flash storm — first frame dt is clamped, the scheduler
 *  resyncs its own clock, and the governor's flash window has slid past any backlog. */
function resumeShow() {
  if (running || !renderer) return;
  running = true;
  last = 0;
  if (audioUnlocked) {
    synth.resume();
    scheduler.start();
  }
  corner.start();
  rafId = window.requestAnimationFrame(frame);
}

/* -------------------------------------------------------------------------------------------- */
/* lifecycle                                                                                    */

function resize() {
  /* The listener is installed unconditionally, so it can fire when the renderer never existed. */
  if (!renderer) return;
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  viewSize.width = w;
  viewSize.height = h;
  viewport.width = w;
  viewport.height = h;
  view.worldWidth = worldWidthFor(w / h);
  view.worldHeight = WORLD_HEIGHT;
  /* The DPR comes from the governor, not from the device: a hot tablet gets fewer pixels even if
   * its screen is a 3x panel. */
  renderer.setPixelRatio(quality.dpr);
  renderer.setSize(w, h, false);
  fallbackCamera.aspect = w / h;
  fallbackCamera.updateProjectionMatrix();
  if (graph) {
    applyQuality(graph, renderer, quality.quality, quality.dpr, viewSize);
    lastQuality = quality.quality;
    lastDpr = quality.dpr;
  }
}

window.addEventListener('resize', resize);
window.addEventListener('orientationchange', resize);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseShow();
  else resumeShow();
});
window.addEventListener('blur', pauseShow);
window.addEventListener('focus', resumeShow);

/* Esc exits fullscreen natively (we cannot and must not prevent that); the show keeps running,
 * dims briefly, and toasts the hint (DESIGN "Exit and the parent panel"). */
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && showStarted) {
    dimUntil = now() + DIM_MS;
    toasts.show('Left fullscreen — the show keeps running');
  }
});

/* iOS Safari fires gesturestart for pinch-zoom; the viewport meta and touch-action CSS carry most
 * of the suppression, this carries the rest (index.html documents this listener as ours). */
window.addEventListener('gesturestart', (ev) => ev.preventDefault?.());

/* -------------------------------------------------------------------------------------------- */
/* boot                                                                                         */

buildShow(state.seed);
resize();
start();

console.log('MASH booted', {
  three: THREE.REVISION,
  seed: state.seed,
  dpr: quality.dpr,
  spectacleEvery: TUNING.SPECTACLE_EVERY,
  spectacleMinGapMs: SPECTACLE_MIN_GAP_MS,
  hypeHalfLifeMs: TUNING.HYPE_HALF_LIFE_MS,
});

/** The quality governor's + show's read surface, for the smoke test and console poking. The smoke
 *  ticket needs: active particle count, hype, quality, frames — plus the session identity. */
function stats() {
  const s = quality.stats();
  return {
    particles: buffers.counts.particles,
    emoji: buffers.counts.emoji,
    frames,
    ...s,
  };
}

/** #4's integration seam, kept from the scaffold (debug/console use; boot uses buildShow). */
function setModel(next) {
  model = next || null;
}

window.__MASH__ = {
  state,
  get model() { return model; },
  get scene() { return graph ? graph.scene : fallbackScene; },
  get camera() { return graph ? graph.camera : fallbackCamera; },
  get renderer() { return renderer; },
  get frames() { return frames; },
  get running() { return running; },
  /* --- smoke-ticket extensions --- */
  get particles() { return buffers.counts.particles; },
  get emoji() { return buffers.counts.emoji; },
  get liveParticles() { return model ? model.liveCount : 0; },
  get hype() { return state.hype; },
  get quality() { return quality.quality; },
  get dpr() { return quality.dpr; },
  get seed() { return state.seed; },
  get damped() { return damped; },
  get panelOpen() { return panel.isOpen(); },
  setModel,
  stats,
};
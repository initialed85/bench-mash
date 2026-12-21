/**
 * MASH — effect model.
 *
 * The single source of truth for the show: input events in, simulated particles out. PURE (AGENTS.md)
 * — no WebGL, no DOM, no audio, and no clock of its own: time comes in on update(dt, t) in
 * **milliseconds**, and randomness comes from an injected rng. That is what lets the whole effect
 * system be unit-tested in node (tools/model.test.mjs) and replayed from a seed.
 *
 * Agreed with ticket 5 (the renderer) and frozen in ticket 4's body:
 *   - the model integrates motion and life; the renderer only reads and compacts into GPU buffers;
 *   - particles live in ONE pool preallocated at PARTICLE_CAP and are recycled through a free list,
 *     so the frame loop allocates nothing;
 *   - liveCap is computed here and exported for the renderer to read, so there is one formula and
 *     one owner (two copies drift, and the symptom is particles that simulate but never draw);
 *   - the model owns flash enforcement: update() asks the governor before emitting, so a denied flash
 *     is never queued or retried and governor.allow() never appears in render code.
 */

import { TUNING } from '../state.js';
import { PALETTES, colorAt, hslToRgb } from '../palette.js';
import { createFlashGovernor } from './governor.js';
import { createChooser } from './chooser.js';
import * as burst from './burst.js';
import * as ring from './ring.js';
import * as flashFx from './flash.js';
import * as ribbon from './ribbon.js';
import * as shake from './shake.js';
import * as warp from './warp.js';

/** Built-in kinds. #6 (emoji) and #5 (wash, zoomPulse) add more via registerEffect. */
export const EFFECT_KINDS = Object.freeze(['burst', 'ring', 'flash', 'ribbon', 'shake', 'warp']);

/** The spectacle event names #7 (audio) and #8 (panel) listen for. Frozen strings. */
export const SPECTACLES = Object.freeze([
  'emojiStorm',
  'rainbowCascade',
  'paletteSwap',
  'megaRing',
  'warpSurge',
]);

/** Spectacle -> the effect kind it should show, hype-weighted by the chooser. */
const SPECTACLE_EFFECT = Object.freeze({
  emojiStorm: 'burst',
  rainbowCascade: 'ring',
  paletteSwap: 'ring',
  megaRing: 'ring',
  warpSurge: 'warp',
});

/**
 * Allocate the pool once. Fields are fixed for the session because the renderer reads them by
 * position into instanced attributes — adding a field later is a breaking change for ticket 5.
 */
function makeParticle() {
  return {
    x: 0, y: 0, /* normalised [0,1], 0,0 = top-left (the router's space) */
    vx: 0, vy: 0,
    life: 0, maxLife: 1,
    size: 0,
    r: 1, g: 1, b: 1, /* colour, from the live palette */
    kind: 0, /* index into kindNames */
    glyph: 0, /* emoji atlas index (ticket 6); 0 for non-emoji kinds */
    spin: 0,
    drag: 1, gravity: 0, curl: 0,
    alive: false,
  };
}

export function createModel(state, rng) {
  const kindNames = [...EFFECT_KINDS];
  const handlers = new Map();
  for (const mod of [burst, ring, flashFx, ribbon, shake, warp]) {
    handlers.set(mod.EFFECT.kind, mod.EFFECT);
  }

  /** One pool, allocated once, never grown. */
  const pool = new Array(TUNING.PARTICLE_CAP);
  for (let i = 0; i < TUNING.PARTICLE_CAP; i++) pool[i] = makeParticle();

  /** Free-list of pool indices available for reuse. */
  const free = [];
  for (let i = TUNING.PARTICLE_CAP - 1; i >= 0; i--) free.push(i);

  /** Dense array of live pool indices, for zero-allocation enumeration by the renderer. */
  const live = [];

  const governor = createFlashGovernor();
  const chooser = createChooser(kindNames, rng);

  /** Cooldown bookkeeping per kind (ms), so one effect cannot machine-gun every frame. */
  const cooldownUntil = new Map();
  /** Spawn tokens for the global per-second budget. */
  let spawnTokens = TUNING.MAX_SPAWNS_PER_S;
  let tokenRefillAt = 0;
  let lastT = 0;

  const model = {
    pool,
    live,
    governor,
    chooser,
    kindNames,

    /** The renderer reads this instead of recomputing it — one formula, one owner. */
    get liveCap() {
      const q = state.quality ?? 1;
      return Math.min(
        TUNING.PARTICLE_CAP,
        Math.max(TUNING.MIN_ACTIVE_PARTICLES, Math.round(q * TUNING.PARTICLE_CAP)),
      );
    },

    get liveCount() {
      return live.length;
    },

    /** Zero-allocation access for the renderer's compaction pass. No iterators, no closures. */
    liveAt(i) {
      return live[i] === undefined ? null : pool[live[i]];
    },

    /** Register an extra effect kind (#6 emoji, #5 wash/zoomPulse) without editing this file. */
    registerEffect(kind, fn) {
      handlers.set(kind, fn);
      if (!kindNames.includes(kind)) kindNames.push(kind);
      return fn;
    },

    /**
     * Queue a normalised input event. Never awaits and never allocates a scene; update() consumes it.
     * @param {{kind:string,x:number,y:number,t:number,strength?:number}} event
     */
    push(event) {
      pending.push(event);
      return pending.length;
    },

    /**
     * Advance the simulation.
     *
     * Order matters and is pinned here so #5 and #9 cannot disagree: the caller has already drained
     * input and sampled frame time into state.quality, so this sees the CURRENT frame's measurement.
     *
     * @param {number} dt  ms since the last call, clamped to [0,100]
     * @param {number} t   ms, the same clock the router and the renderer use
     * @returns {number} spawns emitted this step
     */
    update(dt, t) {
      lastT = t;
      const step = Math.min(100, Math.max(0, dt));

      /* Refill the spawn budget proportionally to elapsed time. */
      spawnTokens = Math.min(TUNING.MAX_SPAWNS_PER_S, spawnTokens + (step / 1000) * TUNING.MAX_SPAWNS_PER_S);

      /* ---- 1. consume input events into spawns ---- */
      let emitted = 0;
      while (pending.length > 0) {
        const event = pending.shift();
        emitted += model._spawnFor(event, t);
      }

      /* ---- 2. integrate motion and life (the renderer integrates nothing) ---- */
      const dtS = step / 1000;
      for (let i = live.length - 1; i >= 0; i--) {
        const idx = live[i];
        const p = pool[idx];
        p.life -= step;
        if (p.life <= 0) {
          /* Recycle: swap-remove from the dense array, return THIS pool index to the free list.
           * Swap-remove is what keeps enumeration dense and allocation-free; the order of live
           * particles therefore shuffles as they die, which the renderer must not depend on. */
          p.alive = false;
          const lastIdx = live.length - 1;
          live[i] = live[lastIdx];
          live.pop();
          free.push(idx);
          continue;
        }
        /* Drag, gravity, curl, then integrate position in normalised space. */
        p.vx *= p.drag;
        p.vy *= p.drag;
        p.vy += p.gravity * dtS;
        if (p.curl !== 0) {
          const a = p.curl * dtS;
          const cos = Math.cos(a);
          const sin = Math.sin(a);
          const nvx = p.vx * cos - p.vy * sin;
          p.vy = p.vx * sin + p.vy * cos;
          p.vx = nvx;
        }
        p.x += p.vx * dtS;
        p.y += p.vy * dtS;
        /* spin is per-particle and renderer-owned for now; the model never integrates it. */
      }

      return emitted;
    },

    /**
     * Choose a kind for an event and spawn its particles, honouring cooldowns, the spawn budget and
     * (for flash) the governor. Internal but exposed for tests.
     * @private
     */
    _spawnFor(event, t) {
      const kind = event.kind && handlers.has(event.kind) ? event.kind : chooser.next(state.hype);
      const handler = handlers.get(kind);
      if (!handler) return 0;

      /* Per-kind cooldown: keeps one effect from dominating consecutive frames. */
      const until = cooldownUntil.get(kind) ?? 0;
      if (t < until) return 0;

      /* Shared scratch: every built-in shape() fully overwrites the fields the model reads
       * (count/life/size/drag/gravity/curl/speed), so reuse keeps the frame loop allocation-free.
       * A registered custom kind must likewise set every field it expects to be read. */
      const out = _outScratch;
      handler.shape(state, rng, event, out);

      /* Flash is the only kind the governor gates, and it gates it HERE — one enforcement point. */
      if (kind === 'flash') {
        if (!governor.allow(t, state)) {
          /* Denied: dropped, never queued or retried. */
          cooldownUntil.set(kind, t + TUNING.MIN_FLASH_GAP_MS);
          return 0;
        }
      }

      let spawned = 0;
      const want = out.count ?? 0;
      const cap = model.liveCap;
      for (let n = 0; n < want; n++) {
        /* Global spawn budget. */
        if (spawnTokens < 1) break;
        /* Never exceed what the renderer can actually draw. */
        if (live.length >= cap) break;
        /* Never grow past the pool. */
        if (free.length === 0) break;

        const idx = free.pop();
        const p = pool[idx];
        const angle = (n / Math.max(1, want)) * Math.PI * 2 + rng.next() * 0.2;

        /* Colour from the live palette at this instant (shared scratch, no allocation).
         * state.palette is an INDEX into PALETTES (see state.js) — resolve it here. A bare ??
         * chain would pass the index 0 straight through (0 is not nullish) and colorAt would
         * read .stops off a number: the default session state must work, not just injected ones. */
        const pal = state.paletteObj
          ?? (typeof state.palette === 'number'
            ? (PALETTES[state.palette % PALETTES.length] ?? PALETTES[0])
            : state.palette)
          ?? PALETTES[0];
        const c = colorAt(pal, t);
        const rgb = hslToRgb(c.h, c.s, c.l, _rgbScratch);

        p.x = event.x ?? 0.5;
        p.y = event.y ?? 0.5;
        p.life = out.life ?? 500;
        p.maxLife = p.life;
        p.size = out.size ?? 0.02;
        p.r = rgb.r;
        p.g = rgb.g;
        p.b = rgb.b;
        p.kind = kindNames.indexOf(kind);
        p.glyph = 0;
        p.alive = true;
        p.drag = out.drag ?? 1;
        p.gravity = out.gravity ?? 0;
        p.curl = out.curl ?? 0;
        if (handler.emit) handler.emit(out, p, rng, angle);
        else {
          p.vx = 0;
          p.vy = 0;
        }

        live.push(idx);
        spawned++;
        spawnTokens -= 1;
      }

      /* Set the next cooldown from this effect's own lifetime. */
      cooldownUntil.set(kind, t + Math.min(400, (out.life ?? 200) * 0.5));
      return spawned;
    },

    /** Force a specific kind regardless of the chooser (used by spectacle events and tests). */
    force(kind, event, t) {
      return model._spawnFor({ ...event, kind }, t);
    },

    /** Clear every particle and all rate-limit state. */
    reset() {
      live.length = 0;
      free.length = 0;
      for (let i = TUNING.PARTICLE_CAP - 1; i >= 0; i--) free.push(i);
      for (const p of pool) p.alive = false;
      cooldownUntil.clear();
      pending.length = 0;
      spawnTokens = TUNING.MAX_SPAWNS_PER_S;
      governor.reset();
    },

    /** The clock the model last saw, for diagnostics. */
    get t() {
      return lastT;
    },
  };

  /** Queued input events, consumed by update(). */
  const pending = [];
  /** Shared colour scratch so per-particle colouring never allocates. */
  const _rgbScratch = { r: 0, g: 0, b: 0 };
  /** Shared spawn-params scratch, reused across _spawnFor calls (see there for the contract). */
  const _outScratch = {};

  return model;
}

/**
 * Pick a spectacle name, hype-weighted. #7 plays a sound for it and #8 may toast it.
 * @returns {string} one of SPECTACLES
 */
export function chooseSpectacle(rng, hype = 0) {
  /* High hype biases toward the bigger, louder spectacles. */
  const weights = SPECTACLES.map((s) => (s === 'megaRing' || s === 'warpSurge' ? 1 + hype * 2 : 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng.next() * total;
  for (let i = 0; i < SPECTACLES.length; i++) {
    r -= weights[i];
    if (r <= 0) return SPECTACLES[i];
  }
  return SPECTACLES[SPECTACLES.length - 1];
}
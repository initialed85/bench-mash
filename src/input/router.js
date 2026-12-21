/**
 * MASH — input router.
 *
 * PURE by contract (AGENTS.md): no DOM, no clock. This module takes already-captured browser events
 * and normalises them into the one event shape the effect model consumes. main.js owns the
 * addEventListener calls and the Date.now()/performance.now() reads; devices.js owns the raw DOM
 * adapters; nothing here touches a global.
 *
 * DESIGN.md "Rules for the input layer": every input produces a visible effect within one frame, so
 * these functions never await and never allocate a scene — they return a small plain object the
 * caller pushes straight into the model.
 *
 * Coordinates are normalised to [0,1] with (0,0) top-left, so the renderer can map to NDC without
 * knowing pixel sizes. Time is always injected in **milliseconds**.
 */

/** Event kinds the model understands. */
export const EVENT_KINDS = Object.freeze([
  'key',
  'down',
  'move',
  'up',
  'hold',
  'drag',
  'stick',
  'button',
  'trigger',
  'pinch',
]);

/** Keys that mean something structural rather than "make a noise". */
const STRUCTURAL_KEYS = new Set(['Escape', 'Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

/**
 * Normalise a keyboard event.
 *
 * `key` is the DOM `event.key` string; `t` is ms from the caller. Modifier-only presses and Escape are
 * reported as structural: they must not spawn particles, but they DO still reach the exit-combo logic
 * (which ignores them) and the mute/exit handling in main.js.
 *
 * Note on `M`: DESIGN.md gives `M` three jobs — a show input (any key => burst), the first letter of
 * the M-A-S-H exit combo, and a mute toggle when it lands alone with no combo in flight. Disambiguation
 * is the CALLER's job (it owns panel state and mute state); this function only reports the key and
 * whether it is a bare letter, so no information is lost on the way down.
 */
export function normaliseKey(evt, t) {
  const key = typeof evt === 'string' ? evt : evt?.key;
  if (typeof key !== 'string' || key.length === 0) return null;

  const structural = STRUCTURAL_KEYS.has(key) || key.length > 1;
  return {
    type: 'key',
    kind: 'key',
    key: key.toLowerCase(),
    /* A single lowercase letter is what the exit combo consumes. */
    isLetter: key.length === 1 && /[a-z]/i.test(key),
    structural,
    /* Structural keys still spawn nothing; everything else is a full-strength show input. */
    strength: structural ? 0 : 1,
    /* Position: last known cursor/touch point, filled in by the caller if it tracks one. */
    x: evt?.x ?? 0.5,
    y: evt?.y ?? 0.5,
    t,
  };
}

/**
 * Normalise a pointer event (mouse or touch, already captured).
 *
 * `x`/`y` may be pixels; pass `width`/`height` and they are normalised. If the caller already
 * normalised, it passes width/height of 1 and the values pass through.
 */
export function normalisePointer(evt, t, viewport = {}) {
  const w = viewport.width || 1;
  const h = viewport.height || 1;
  const x = clamp01((evt?.x ?? 0) / w);
  const y = clamp01((evt?.y ?? 0) / h);
  /* Pressure is 0..1 where supported (pen/touch); mouse gets a steady 1. */
  const pressure = typeof evt?.pressure === 'number' && evt.pressure > 0 ? evt.pressure : 1;
  return {
    type: evt?.type ?? 'pointerdown',
    x,
    y,
    strength: pressure,
    t,
    id: evt?.id ?? evt?.pointerId ?? 0,
  };
}

/**
 * Classify a pointer event into the model's vocabulary, given what the router last saw for this
 * pointer id. Kept as a pure function over (lastState, event) so it is testable without a DOM.
 */
export function classifyPointer(last, evt, t, viewport) {
  const p = normalisePointer(evt, t, viewport);
  const type = evt?.type ?? 'pointerdown';
  if (type === 'pointerdown') return { ...p, kind: 'down' };
  if (type === 'pointerup' || type === 'pointercancel') return { ...p, kind: 'up' };
  /* move becomes drag once the pointer has actually travelled. */
  const moved = last ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
  return { ...p, kind: moved > 0.001 ? 'drag' : 'move' };
}

/**
 * Normalise a gamepad snapshot (already read from navigator.getGamepads() by the caller).
 *
 * Axis values are -1..1; the model wants a direction, so sticks are normalised to a unit-ish vector
 * with magnitude preserved for strength. Deadzone is applied here rather than in the renderer so a
 * drifting stick does not spawn particles.
 */
export function normaliseGamepad(snapshot, t, opts = {}) {
  if (!snapshot) return [];
  const deadzone = opts.deadzone ?? 0.2;
  const out = [];

  const axes = snapshot.axes ?? [];
  const lx = axes[0] ?? 0;
  const ly = axes[1] ?? 0;
  const mag = Math.hypot(lx, ly);
  if (mag > deadzone) {
    /* Centre of the screen is the origin; direction points where the stick points. */
    out.push({
      type: 'stick',
      kind: 'stick',
      x: 0.5,
      y: 0.5,
      dx: lx / Math.max(mag, 1e-6),
      dy: ly / Math.max(mag, 1e-6),
      strength: Math.min(1, mag),
      t,
    });
  }

  const buttons = snapshot.buttons ?? [];
  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    if (!b || !(b.pressed || b.value > 0)) continue;
    /* Buttons 6/7 are the triggers on a standard mapping; they get a bigger burst + rumble. */
    const isTrigger = i === 6 || i === 7;
    out.push({
      type: isTrigger ? 'trigger' : 'button',
      kind: isTrigger ? 'trigger' : 'button',
      x: 0.5,
      y: 0.5,
      button: i,
      strength: Math.min(1, b.value || (b.pressed ? 1 : 0)),
      t,
    });
  }
  return out;
}

/** Pinch from two touch points: direction is out (>1) or in (<1). */
export function normalisePinch(prevDist, dist, t) {
  if (!prevDist || prevDist <= 0) return null;
  const ratio = dist / prevDist;
  return {
    type: 'pinch',
    kind: 'pinch',
    x: 0.5,
    y: 0.5,
    ratio,
    /* Pinch-out is a big ring; pinch-in is a bloom collapse. */
    strength: Math.min(1, Math.abs(ratio - 1) * 2),
    t,
  };
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/**
 * A router that owns per-pointer memory (last position, press time) but no clock of its own.
 *
 * `onEvent` is called with each normalised event; main.js wires that to model.push(). The router
 * does NOT emit 'hold' events: hold detection (DESIGN.md's sustained emitter) is owned by the
 * caller, which has the clock and the panel state — the router exposes per-pointer `downAt` via
 * `pointerState(id)` so the caller can decide when a hold is due. 'hold' stays in EVENT_KINDS
 * because the model and the audio/panel tickets listen for it; the router is simply not its source.
 */
export function createRouter(opts = {}) {
  const onEvent = opts.onEvent ?? (() => {});
  const pointers = new Map();

  const router = {
    /** Feed any raw event through; returns the normalised event(s) it produced. */
    handle(type, evt, t, viewport) {
      let produced = [];
      if (type === 'key') {
        const e = normaliseKey(evt, t);
        if (e) produced = [e];
      } else if (type === 'pointer') {
        const last = pointers.get(evt?.pointerId ?? evt?.id ?? 0) ?? null;
        const e = classifyPointer(last, evt, t, viewport);
        pointers.set(e.id, { x: e.x, y: e.y, downAt: e.kind === 'down' ? t : last?.downAt ?? null });
        produced = [e];
      } else if (type === 'gamepad') {
        produced = normaliseGamepad(evt, t);
      }
      for (const e of produced) onEvent(e);
      return produced;
    },

    /** Per-pointer state the caller may need (e.g. to decide whether a hold is due). */
    pointerState(id) {
      return pointers.get(id) ?? null;
    },
  };

  return router;
}
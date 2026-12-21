/**
 * MASH — the corner touch-hold exit affordance (ticket 6).
 *
 * DESIGN.md "Exit and the parent panel": a >=96x96 CSS px hit target in the top-left safe-area
 * corner, held for TUNING.EXIT_HOLD_MS (1200ms on t4's branch) opens the grown-up panel. The
 * hit-test STATE MACHINE is src/input/exit-combo.js's createHoldTrigger (branch
 * origin/slop-bot/t4/work — read, not edited here, and not importable from master yet). This
 * module owns the DOM half only: the element, the pointer plumbing, and the subtle visual hint
 * that appears once the show has run for 60s.
 *
 * Module contract (noted on ticket 6 for the integrator, ticket 7):
 *
 *   createCornerExit({ onHoldStart, onHoldEnd, hintAfterMs?, setTimeout?, clearTimeout? })
 *     -> { el, start(), stop(), setHoldProgress(p), showHintNow(), holding }
 *
 *   - Wire `onHoldStart`/`onHoldEnd` to the hold trigger: held = true on start, false on end;
 *     per frame call `trigger.update(t, held)` and open the panel when it returns true.
 *   - `setHoldProgress(0..1)` drives the fill ring via the --hold custom property. NOTE: t4's
 *     createHoldTrigger.heldFor currently always returns 0 (`heldSince === null ? 0 : 0`), so
 *     progress needs the integrator's own clock until that getter is fixed on the t4 side.
 *   - `start()` is called by the integrator when the show starts (after the splash); the hint
 *     class lands after hintAfterMs (default 60000). `stop()` cancels it.
 *   - The element is aria-hidden on purpose: the accessible path to the panel is the typed
 *     M-A-S-H combo (#stage-desc already announces "Hold the top-left corner…"), and a hold is
 *     not keyboard-expressible, so a focusable button here would be a lie.
 *
 * Pointer events are deliberately NOT stopped or default-prevented: a tap in the corner is also
 * a show input, and "a curious child triggering it is fine" (DESIGN.md).
 */

/**
 * @param {object} [opts]
 * @param {Element}  [opts.el]            the affordance element (default: #corner-exit)
 * @param {Document} [opts.document]      default: globalThis.document
 * @param {Window}   [opts.window]        default: globalThis.window
 * @param {number}   [opts.hintAfterMs=60000]  show-runtime before the subtle hint appears
 * @param {Function} [opts.onHoldStart]   (ev) => void — finger went down on the target
 * @param {Function} [opts.onHoldEnd]     (ev) => void — hold broken (up/cancel/leave)
 * @param {Function} [opts.setTimeout]    injectable for tests
 * @param {Function} [opts.clearTimeout]  injectable for tests
 * @returns {{ el: Element, start: Function, stop: Function, setHoldProgress: Function,
 *             showHintNow: Function, holding: boolean }}
 */
export function createCornerExit(opts = {}) {
  const doc = opts.document ?? globalThis.document;
  const win = opts.window ?? globalThis.window;
  const el = opts.el ?? doc.getElementById('corner-exit');
  const schedule = opts.setTimeout ?? ((fn, ms) => (win?.setTimeout ?? globalThis.setTimeout)(fn, ms));
  const cancel = opts.clearTimeout ?? ((id) => (win?.clearTimeout ?? globalThis.clearTimeout)(id));
  const hintAfterMs = Number.isFinite(opts.hintAfterMs) && opts.hintAfterMs >= 0 ? opts.hintAfterMs : 60000;

  let holding = false;
  let hintTimer = null;

  function setHoldProgress(p) {
    const v = Math.max(0, Math.min(1, Number(p) || 0));
    /* dataset for the tests and for debugging; --hold for the CSS fill ring. The stub's style
     * object has no setProperty, hence the guard. */
    el.dataset.hold = v.toFixed(2);
    if (typeof el.style.setProperty === 'function') el.style.setProperty('--hold', String(v));
  }

  el.addEventListener('pointerdown', (ev) => {
    if (holding) return;
    holding = true;
    el.classList.add('holding');
    setHoldProgress(0);
    /* Capture keeps the hold alive if the finger drifts a few px; unsupported engines just
     * lean on pointerleave/pointercancel. */
    try { el.setPointerCapture?.(ev.pointerId); } catch { /* fine */ }
    try { opts.onHoldStart?.(ev); } catch (err) { console.warn('MASH: corner onHoldStart threw', err); }
  });

  const endHold = (ev) => {
    if (!holding) return;
    holding = false;
    el.classList.remove('holding');
    setHoldProgress(0);
    try { opts.onHoldEnd?.(ev); } catch (err) { console.warn('MASH: corner onHoldEnd threw', err); }
  };
  el.addEventListener('pointerup', endHold);
  el.addEventListener('pointercancel', endHold);
  el.addEventListener('pointerleave', endHold);
  /* Long-press context menus would eat the hold on some platforms. */
  el.addEventListener('contextmenu', (ev) => ev.preventDefault?.());

  return {
    el,
    /** Call when the show starts: arms the 60s hint. */
    start() {
      if (hintTimer !== null) return;
      hintTimer = schedule(() => { hintTimer = null; el.classList.add('hinted'); }, hintAfterMs);
    },
    /** Call when the show stops (tab hidden, panel open): disarms the hint. */
    stop() {
      if (hintTimer !== null) {
        cancel(hintTimer);
        hintTimer = null;
      }
    },
    setHoldProgress,
    /** Skip the clock (tests, or the integrator's own "show them once" logic). */
    showHintNow() { el.classList.add('hinted'); },
    get holding() { return holding; },
  };
}
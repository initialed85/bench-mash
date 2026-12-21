/**
 * MASH — splash behaviour (ticket 6).
 *
 * DOM territory: this file is allowed to touch the platform (AGENTS.md's purity rule covers
 * src/effects/**, src/state.js, src/render/** and src/input/**, not src/ui/**). It is the module
 * version of the scaffold main.js's inline `dismissSplash`: one tap anywhere, and the show
 * starts. DESIGN.md "Splash": one tap anywhere, best-effort `requestFullscreen`, and an
 * "add to home screen" hint on iOS — never block the show on fullscreen failing.
 *
 * The module contract (noted on ticket 6 for the integrator, ticket 7):
 *
 *   createSplash({ onGesture }) -> { dismiss(), dismissed }
 *
 *   - `onGesture(source)` is called exactly once, on the first user gesture. The integrator
 *     resumes the AudioContext there (browsers only unlock audio inside a gesture).
 *   - Fullscreen is requested best-effort here; failure is swallowed, never thrown at the show.
 *   - The element's `dataset.dismissed` guard is SHARED with the scaffold main.js handler, so
 *     double-wiring both is a visual no-op: whichever runs first owns the fade-out, the other
 *     still fires `onGesture` once. Ticket 7 replaces main.js's inline handler with this module.
 *
 * No top-level side effects: every platform read happens inside the factory, so `node --test`
 * can drive this with tools/stub.mjs (install the stubs, then call createSplash).
 */

/**
 * @param {object} [opts]
 * @param {Element}  [opts.el]          the splash overlay (default: #splash)
 * @param {Document} [opts.document]    default: globalThis.document
 * @param {Window}   [opts.window]      default: globalThis.window
 * @param {(source: string) => void} [opts.onGesture]  called once on first gesture (audio unlock)
 * @param {Function} [opts.setTimeout]  injectable for tests; default: window/global setTimeout
 * @returns {{ dismiss: (source?: string) => void, dismissed: boolean }}
 */
export function createSplash(opts = {}) {
  const doc = opts.document ?? globalThis.document;
  const win = opts.window ?? globalThis.window;
  const el = opts.el ?? doc.getElementById('splash');
  const schedule = opts.setTimeout ?? ((fn, ms) => (win?.setTimeout ?? globalThis.setTimeout)(fn, ms));

  let done = false;
  const attached = [];

  function removeListeners() {
    for (const [type, handler] of attached) win.removeEventListener(type, handler);
    attached.length = 0;
  }

  /** Best-effort fullscreen: iOS Safari has no Fullscreen API, Chrome refuses outside a
   * gesture — both are fine, the show must never wait on or die from this. */
  function requestFullscreen() {
    try {
      const root = doc.documentElement;
      const req = root.requestFullscreen || root.webkitRequestFullscreen;
      if (req) {
        const p = req.call(root);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch { /* unsupported or refused: fine */ }
  }

  function dismiss(source = 'gesture') {
    if (done) return;
    done = true;
    removeListeners();
    /* The gesture hook fires even when the scaffold handler already faded the splash out —
     * audio unlock is the one thing main.js's inline handler cannot do. */
    try {
      opts.onGesture?.(source);
    } catch (err) {
      console.warn('MASH: splash onGesture threw', err);
    }
    requestFullscreen();
    if (el && !el.dataset.dismissed) {
      el.dataset.dismissed = '1';
      el.classList.add('gone');
      schedule(() => {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 450);
    }
  }

  /* The same three gestures the scaffold listens for: pointer, key, touch. Passive — the
   * splash must never delay or block the first frame of the show. */
  for (const type of ['pointerdown', 'keydown', 'touchstart']) {
    const handler = () => dismiss(type);
    win.addEventListener(type, handler);
    attached.push([type, handler]);
  }

  return {
    dismiss,
    get dismissed() { return done; },
  };
}
/**
 * MASH — toasts (ticket 6).
 *
 * Small transient messages above the show: the perf toast ("entered calm mode — device too
 * slow", ticket 9's quality module calls show()), exit hints, and anything else the integrator
 * needs to say without interrupting the fun. A toast is a div in a fixed container, auto-
 * dismissed, capped so a runaway caller cannot paper the screen.
 *
 * Module contract (noted on ticket 6 for the integrator, ticket 7):
 *
 *   createToasts({ container?, max?, timeoutMs?, setTimeout?, clearTimeout? })
 *     -> { el, show(message, opts?), dismissAll(), count }
 *
 *   - `show('entered calm mode — device too slow')` queues a toast; it fades out after
 *     `timeoutMs` (default 4200) unless it carries an action.
 *   - `show(msg, { action: { label, onAction } })` adds a >=48px button inside the toast —
 *     that is the hook the "go wild" perf case and exit hints use.
 *   - The container (#toasts in index.html) gets aria-live="polite" from the factory, so the
 *     stub-created and hand-made containers behave identically.
 *
 * No top-level side effects; timers are injectable for the DOM stub tests.
 */

/** Build one focusable, big-touch control. Kept local: the panel has its own richer version. */
function bigTouch(el) {
  el.style.minHeight = '48px';
  el.style.minWidth = '48px';
  return el;
}

/**
 * @param {object} [opts]
 * @param {Element}  [opts.el]            toast container (default: #toasts)
 * @param {Document} [opts.document]      default: globalThis.document
 * @param {Window}   [opts.window]        default: globalThis.window
 * @param {number}   [opts.max=3]         max simultaneous toasts; oldest is dropped first
 * @param {number}   [opts.timeoutMs=4200] default auto-dismiss delay
 * @param {Function} [opts.setTimeout]    injectable for tests: (fn, ms) => id
 * @param {Function} [opts.clearTimeout]  injectable for tests: (id) => void
 * @returns {{ el: Element, show: Function, dismissAll: Function, count: number }}
 */
export function createToasts(opts = {}) {
  const doc = opts.document ?? globalThis.document;
  const win = opts.window ?? globalThis.window;
  const el = opts.el ?? doc.getElementById('toasts');
  const schedule = opts.setTimeout ?? ((fn, ms) => (win?.setTimeout ?? globalThis.setTimeout)(fn, ms));
  const cancel = opts.clearTimeout ?? ((id) => (win?.clearTimeout ?? globalThis.clearTimeout)(id));
  const max = Number.isFinite(opts.max) && opts.max > 0 ? Math.floor(opts.max) : 3;
  const defaultMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 4200;

  /* Idempotent: index.html ships the attribute, a stub-made container needs it. */
  el.setAttribute('aria-live', 'polite');

  const live = [];

  function dismiss(toast) {
    const i = live.indexOf(toast);
    if (i >= 0) live.splice(i, 1);
    if (toast.parentNode) toast.parentNode.removeChild(toast);
  }

  function show(message, o = {}) {
    const toast = doc.createElement('div');
    toast.className = 'toast';
    toast.textContent = String(message);

    if (o.action && typeof o.action.onAction === 'function') {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = String(o.action.label ?? 'OK');
      bigTouch(btn);
      btn.addEventListener('click', () => {
        try {
          o.action.onAction();
        } catch (err) {
          console.warn('MASH: toast action threw', err);
        }
        dismiss(toast);
      });
      toast.appendChild(btn);
    }

    el.appendChild(toast);
    live.push(toast);
    while (live.length > max) dismiss(live[0]);

    const ms = Number.isFinite(o.timeoutMs) && o.timeoutMs >= 0 ? o.timeoutMs : defaultMs;
    if (ms > 0) {
      const id = schedule(() => dismiss(toast), ms);
      live[live.length - 1]._timer = id;
    }
    return toast;
  }

  function dismissAll() {
    while (live.length) {
      const toast = live[0];
      const id = toast._timer;
      if (id !== undefined) cancel(id);
      dismiss(toast);
    }
  }

  return {
    el,
    show,
    dismissAll,
    get count() { return live.length; },
  };
}
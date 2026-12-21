/**
 * Headless stubs: DOM, canvas 2D and WebAudio, for `node --test` and the smoke/soak tools.
 *
 * Adapted from bench-chroma-rush/tools/stub.mjs. The difference that matters: chroma-rush's game
 * is one classic script it can run in a `vm` sandbox, whereas MASH is ES modules that `import`
 * each other — so there is no sandbox to load into. Instead a test installs these globals on
 * `globalThis` *before* dynamically importing the module under test, and tears them down after:
 *
 *     const { installDom } = await import('./stub.mjs');
 *     const dom = installDom();
 *     const mod = await import('../src/effects/model.js');   // sees dom.document
 *     dom.restore();
 *
 * Scope note: this stubs the *platform*, not three.js. A real WebGL context cannot be faked here
 * and should not be — renderer behaviour is checked in a real browser (tools/smoke.mjs against
 * headless Chromium), while these stubs keep the pure modules and DOM/audio wiring testable in
 * plain node, which is the point of DESIGN.md's "no WebGL, no DOM, no audio in src/effects/**".
 */

/* ---- canvas 2D ----------------------------------------------------------- */

/**
 * A 2D context that records what was drawn instead of rasterising it, so tests can assert on
 * glyphs, gradients and fills (the emoji atlas in ticket 6 needs exactly this).
 */
export function makeCanvasContext(width = 300, height = 150) {
  const calls = [];
  const record = (name) => (...args) => { calls.push({ name, args }); return undefined; };
  const gradient = () => {
    const stops = [];
    return { addColorStop: (o, c) => stops.push({ o, c }), stops };
  };
  const ctx = {
    canvas: { width, height },
    /* what a test usually wants to know: did anything actually get painted? */
    calls,
    clearRect: record('clearRect'),
    fillRect: record('fillRect'),
    strokeRect: record('strokeRect'),
    beginPath: record('beginPath'),
    closePath: record('closePath'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    arc: record('arc'),
    fill: record('fill'),
    stroke: record('stroke'),
    save: record('save'),
    restore: record('restore'),
    translate: record('translate'),
    rotate: record('rotate'),
    scale: record('scale'),
    drawImage: record('drawImage'),
    fillText: record('fillText'),
    strokeText: record('strokeText'),
    createRadialGradient: gradient,
    createLinearGradient: gradient,
    createPattern: () => null,
    measureText: (t) => ({ width: String(t).length * 8 }),
    getImageData: (x, y, w, h) => ({
      width: w, height: h,
      /* all-zero data reads as blank: the tofu detector's failure case, on purpose */
      data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
    }),
    putImageData: record('putImageData'),
    globalAlpha: 1, globalCompositeOperation: 'source-over',
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '10px sans-serif',
    textAlign: 'start', textBaseline: 'alphabetic', lineCap: 'butt', lineJoin: 'miter',
    imageSmoothingEnabled: true, filter: 'none', shadowBlur: 0, shadowColor: 'transparent',
  };
  return ctx;
}

/* ---- DOM ----------------------------------------------------------------- */

function makeClassList(el) {
  const set = new Set();
  return {
    _set: set,
    add: (...c) => c.forEach((x) => set.add(x)),
    remove: (...c) => c.forEach((x) => set.delete(x)),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    contains: (c) => set.has(c),
    get length() { return set.size; },
  };
}

export function makeElement(tag = 'div', opts = {}) {
  const el = {
    tagName: String(tag).toUpperCase(),
    id: opts.id || '',
    className: opts.className || '',
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    width: opts.width ?? 0,
    height: opts.height ?? 0,
    _html: '',
    _text: '',
    attrs: {},
    listeners: {},
    classList: null,
    getContext: () => (el._ctx ||= makeCanvasContext(el.width, el.height)),
    setAttribute: (k, v) => { el.attrs[k] = String(v); },
    getAttribute: (k) => (k in el.attrs ? el.attrs[k] : null),
    removeAttribute: (k) => { delete el.attrs[k]; },
    appendChild: (child) => { child.parentNode = el; el.children.push(child); return child; },
    removeChild: (child) => {
      const i = el.children.indexOf(child);
      if (i >= 0) el.children.splice(i, 1);
      if (child.parentNode === el) child.parentNode = null;
      return child;
    },
    addEventListener: (type, fn) => { (el.listeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => {
      const a = el.listeners[type];
      if (a) el.listeners[type] = a.filter((f) => f !== fn);
    },
    dispatchEvent: (ev) => { (el.listeners[ev.type] || []).forEach((f) => f(ev)); return true; },
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {}, blur() {}, click() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, left: 0, right: el.width, bottom: el.height, width: el.width, height: el.height }),
  };
  el.classList = makeClassList(el);
  Object.defineProperty(el, 'innerHTML', {
    get: () => el._html,
    set: (v) => { el._html = String(v); el.children.length = 0; },
  });
  Object.defineProperty(el, 'textContent', {
    get: () => el._text,
    set: (v) => { el._text = String(v); },
  });
  return el;
}

/**
 * Install DOM globals for the duration of a test. Returns the fake document plus `restore()` and
 * helpers (`byId`, `fire`) — call `restore()` in a `finally`/`afterEach` so modules imported later
 * in the same process do not inherit a stale document.
 */
export function installDom(opts = {}) {
  const els = new Map();
  const handlers = {};

  const document = {
    hidden: opts.hidden ?? false,
    documentElement: makeElement('html'),
    body: makeElement('body'),
    readyState: 'complete',
    getElementById: (id) => {
      if (!els.has(id)) els.set(id, makeElement(opts.tagFor?.(id) || 'div', { id }));
      return els.get(id);
    },
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
    querySelector: (sel) => (sel.startsWith('#') ? document.getElementById(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => {
      const a = handlers[type];
      if (a) handlers[type] = a.filter((f) => f !== fn);
    },
    ...(opts.document || {}),
  };

  const storage = new Map(Object.entries(opts.localStorage || {}));
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };

  const rafQueue = [];
  const window = {
    innerWidth: opts.innerWidth ?? 1280,
    innerHeight: opts.innerHeight ?? 720,
    devicePixelRatio: opts.devicePixelRatio ?? 1,
    document,
    localStorage,
    location: { href: 'http://localhost/', search: opts.search || '', hash: opts.hash || '' },
    matchMedia: (q) => ({ matches: !!opts.media?.[q], media: q, addEventListener() {}, removeEventListener() {} }),
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => {
      const a = handlers[type];
      if (a) handlers[type] = a.filter((f) => f !== fn);
    },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout: opts.setTimeout || ((fn) => { fn(); return 0; }),
    clearTimeout: () => {},
    getGamepads: () => opts.gamepads || [],
    ...(opts.window || {}),
  };

  /* Node 21+ exposes `navigator` as a getter-only global, so plain assignment throws. Save and
   * restore descriptors instead of values, and define rather than assign. */
  const descriptors = {};
  const globals = {
    window,
    document,
    localStorage,
    navigator: { userAgent: 'node', maxTouchPoints: opts.maxTouchPoints ?? 0, ...(opts.navigator || {}) },
  };
  for (const [k, v] of Object.entries(globals)) {
    descriptors[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true, enumerable: true });
  }

  let now = opts.now ?? 0;
  return {
    document, window, localStorage, els, handlers, storage,
    /** Run queued rAF callbacks with a synthetic timestamp. */
    tick: (dt = 16.7) => {
      now += dt;
      const batch = rafQueue.splice(0, rafQueue.length);
      batch.forEach((fn) => fn(now));
      return batch.length;
    },
    byId: (id) => document.getElementById(id),
    fire: (type, ev) => (handlers[type] || []).slice().forEach((f) => f(ev)),
    /** A pointer/mouse event with the bits the input layer reads. */
    P: (o = {}) => ({ preventDefault() {}, stopPropagation() {}, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 0, clientY: 0, ...o }),
    K: (key, o = {}) => ({ preventDefault() {}, stopPropagation() {}, key, code: o.code || key, ...o }),
    restore: () => {
      for (const [k, d] of Object.entries(descriptors)) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
      rafQueue.length = 0;
    },
  };
}

/* ---- WebAudio ------------------------------------------------------------ */

/**
 * A WebAudio graph mock that records connections and automation, modelled on
 * bench-chroma-rush/tools/mockaudio.mjs. Enough to test the lookahead scheduler (ticket 7):
 * how many voices, at what times, at what frequency — not how it sounds.
 */
export function makeAudioContext(opts = {}) {
  const log = { nodes: [], connections: [], automation: [], started: [], stopped: [] };
  let time = opts.currentTime ?? 0;

  class Param {
    constructor(name, value, node) { this.name = name; this.value = value; this.node = node; }
    _rec(kind, value, t) {
      const rec = { kind, name: this.name, value, time: t, node: this.node.kind };
      log.automation.push(rec);
      this.value = value;
      return this;
    }
    setValueAtTime(v, t) { return this._rec('setValueAtTime', v, t); }
    linearRampToValueAtTime(v, t) { return this._rec('linearRamp', v, t); }
    exponentialRampToValueAtTime(v, t) { return this._rec('expRamp', v, t); }
    setTargetAtTime(v, t) { return this._rec('setTarget', v, t); }
    cancelScheduledValues() { return this; }
  }

  class Node {
    constructor(kind) {
      this.kind = kind;
      this.outs = [];
      log.nodes.push(this);
    }
    connect(dst) { this.outs.push(dst); log.connections.push({ from: this.kind, to: dst.kind }); return dst; }
    disconnect() { this.outs.length = 0; }
  }

  const ctx = {
    log,
    get currentTime() { return time; },
    advance: (dt) => { time += dt; return time; },
    sampleRate: opts.sampleRate ?? 48000,
    state: 'running',
    /* the sink is not a node the app created, so it stays out of log.nodes */
    destination: { kind: 'destination', connect() {}, disconnect() {} },
    resume: () => { ctx.state = 'running'; return Promise.resolve(); },
    suspend: () => { ctx.state = 'suspended'; return Promise.resolve(); },
    close: () => Promise.resolve(),
    createGain: () => { const n = new Node('gain'); n.gain = new Param('gain', 1, n); return n; },
    createOscillator: () => {
      const n = new Node('oscillator');
      n.type = 'sine';
      n.frequency = new Param('frequency', 440, n);
      n.detune = new Param('detune', 0, n);
      n.start = (t) => log.started.push({ kind: n.kind, type: n.type, freq: n.frequency.value, time: t ?? time });
      n.stop = (t) => log.stopped.push({ kind: n.kind, time: t ?? time });
      return n;
    },
    createBiquadFilter: () => {
      const n = new Node('biquad');
      n.type = 'lowpass';
      n.frequency = new Param('frequency', 350, n);
      n.Q = new Param('Q', 1, n);
      n.gain = new Param('gain', 0, n);
      return n;
    },
    createDynamicsCompressor: () => {
      const n = new Node('compressor');
      n.threshold = new Param('threshold', -24, n);
      n.knee = new Param('knee', 30, n);
      n.ratio = new Param('ratio', 12, n);
      n.attack = new Param('attack', 0.003, n);
      n.release = new Param('release', 0.25, n);
      return n;
    },
    createBufferSource: () => {
      const n = new Node('bufferSource');
      n.buffer = null;
      n.playbackRate = new Param('playbackRate', 1, n);
      n.start = (t) => log.started.push({ kind: n.kind, time: t ?? time });
      n.stop = (t) => log.stopped.push({ kind: n.kind, time: t ?? time });
      return n;
    },
    createBuffer: (channels, length, sampleRate) => ({
      numberOfChannels: channels, length, sampleRate,
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    }),
    createStereoPanner: () => { const n = new Node('panner'); n.pan = new Param('pan', 0, n); return n; },
    createWaveShaper: () => { const n = new Node('waveShaper'); n.curve = null; n.oversample = 'none'; return n; },
    createConvolver: () => { const n = new Node('convolver'); n.buffer = null; return n; },
    createDelay: () => { const n = new Node('delay'); n.delayTime = new Param('delayTime', 0, n); return n; },
  };

  return ctx;
}

/** Install an AudioContext (and webkitAudioContext) global, as src/audio/ will expect. */
export function installAudio(opts = {}) {
  const ctx = makeAudioContext(opts);
  const saved = { AudioContext: globalThis.AudioContext, webkitAudioContext: globalThis.webkitAudioContext };
  globalThis.AudioContext = function AudioContext() { return ctx; };
  globalThis.webkitAudioContext = globalThis.AudioContext;
  return {
    ctx,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

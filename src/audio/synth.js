/**
 * MASH — audio synth (ticket 5).
 *
 * WebAudio only, zero samples: every voice here is synthesised at runtime, exactly like
 * the emoji atlas is drawn at runtime. DESIGN.md "Audio" owns the brief; this file owns
 * the voices and the master bus.
 *
 * Contract with the rest of the app (the integration ticket owns src/main.js — do not
 * wire audio into the frame loop from here):
 *
 *  - The AudioContext is created LAZILY by unlock(), which the integrator calls from the
 *    splash gesture (the first tap is the gesture browsers require). Nothing in this module
 *    touches a browser global at import time, so it imports cleanly in plain node and the
 *    test suite can install its own mocks.
 *  - Master bus: voices -> masterGain -> DynamicsCompressor -> destination. Default gain is
 *    MODEST (0.25) with a hard ceiling (0.5). Ears matter more than fidelity: a toddler
 *    mashing six pads should never be able to hurt anyone, so the compressor is always on
 *    and setVolume clamps hard.
 *  - ≤16 concurrent voices (DESIGN.md performance budget). A voice over budget is DROPPED,
 *    never queued: a dropped blip is invisible to a toddler, a lagging one is worse than
 *    silence.
 *  - Mute + volume persist under localStorage `mash.v1.*`; every storage call is guarded so
 *    the app works identically with storage blocked (private mode, kiosk profiles).
 *  - Haptics: rumble() fires gamepad.vibrationActuator.playEffect('dual-rumble', …) inside
 *    try/catch and is ignored silently where unsupported.
 */

/** Default master gain — modest on purpose (DESIGN.md "Audio"). */
export const MASTER_DEFAULT = 0.25;
/** Hard ceiling setVolume will not exceed, whatever the panel asks for. */
export const MASTER_CEILING = 0.5;
/** Concurrent-voice budget (DESIGN.md performance budget). */
export const MAX_VOICES = 16;

const BLIP_BASE = 440; // A4 — mashing walks this scale, so blips are a melody, not a honk.

/** Minor pentatonic, semitones over the root. Blips walk it up then back down. */
const PENTATONIC = [0, 3, 5, 7, 10];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);

/**
 * Pitch for a blip at a given combo count: walks the pentatonic up and back down so
 * continuous mashing loops a melody instead of climbing out of earshot. Pure — exported
 * for the tests.
 * @param {number} combo
 * @returns {number} frequency in Hz
 */
export function blipFreq(combo) {
  const len = PENTATONIC.length;
  const span = 2 * len - 2; // 8 unique steps: up the scale, back down, no repeated peaks
  const n = Number.isFinite(combo) ? Math.floor(combo) : 0;
  const c = ((n % span) + span) % span;
  const semis = c < len ? PENTATONIC[c] : PENTATONIC[span - c];
  return BLIP_BASE * Math.pow(2, semis / 12);
}

/**
 * Fire a dual-rumble on every gamepad that supports it. Silently a no-op where the
 * vibrationActuator is missing, throws, or rejects — haptics are a bonus, never a
 * dependency.
 * @param {{duration?: number, strong?: number, weak?: number}} [opts]
 * @returns {boolean} true if at least one pad was asked to rumble
 */
export function rumble(opts = {}) {
  const duration = Math.max(1, opts.duration ?? 150);
  const strong = clamp01(opts.strong ?? 0.8);
  const weak = clamp01(opts.weak ?? 0.4);
  try {
    const getPads = globalThis.navigator && globalThis.navigator.getGamepads;
    const pads = (typeof getPads === 'function' ? getPads.call(globalThis.navigator) : null) || [];
    let fired = 0;
    for (const pad of pads) {
      const actuator = pad && pad.vibrationActuator;
      if (!actuator || typeof actuator.playEffect !== 'function') continue;
      try {
        const p = actuator.playEffect('dual-rumble', {
          duration,
          strongMagnitude: strong,
          weakMagnitude: weak,
        });
        if (p && typeof p.catch === 'function') p.catch(() => {}); // rejection must not echo
        fired++;
      } catch { /* one bad pad must not stop the others */ }
    }
    return fired > 0;
  } catch {
    return false;
  }
}

/**
 * Build a synth. One factory call per AudioContext; call unlock() from a user gesture
 * before making any sound.
 */
export function createSynth() {
  /** @type {AudioContext|null} */
  let ctx = null;
  /** @type {GainNode|null} master gain, before the compressor */
  let master = null;
  /** @type {DynamicsCompressorNode|null} */
  let compressor = null;
  /** @type {AudioBuffer|null} one second of white noise, generated at unlock */
  let noiseBuf = null;

  let muted = false;
  let volume = MASTER_DEFAULT;
  let droppedVoices = 0;
  /** End times (AudioContext seconds) of voices currently scheduled; pruned on spawn. */
  let live = [];

  const now = () => (ctx ? ctx.currentTime : 0);

  /* ---- persistence: mash.v1.*, never required ------------------------------ */

  const storage = () => {
    try {
      return globalThis.localStorage || null;
    } catch {
      return null; // some browsers throw on *access* when storage is blocked
    }
  };

  const loadPrefs = () => {
    const s = storage();
    if (!s) return;
    try {
      if (s.getItem('mash.v1.muted') === '1') muted = true;
    } catch { /* blocked */ }
    try {
      const v = parseFloat(s.getItem('mash.v1.volume'));
      if (Number.isFinite(v)) volume = clamp(v, 0, MASTER_CEILING);
    } catch { /* blocked */ }
  };

  const savePref = (key, value) => {
    const s = storage();
    if (!s) return;
    try {
      s.setItem(key, String(value));
    } catch { /* blocked: the app must still work */ }
  };

  /* ---- voices ---------------------------------------------------------------- */

  /**
   * Spawn a voice if the budget allows. `endTime` is when the voice finishes (AudioContext
   * seconds). Over budget the voice is dropped, never queued.
   */
  const voice = (startTime, endTime, build) => {
    if (!ctx || muted) return false;
    live = live.filter((t) => t > startTime);
    if (live.length >= MAX_VOICES) {
      droppedVoices++;
      return false;
    }
    live.push(endTime);
    build();
    return true;
  };

  /** One enveloped oscillator voice. Returns true if it was actually spawned. */
  const tone = ({ freq, freq2 = 0, type = 'sine', dur = 0.15, gain = 0.1, when = 0, attack = 0.004, dest = null }) => {
    const t0 = when || now();
    return voice(t0, t0 + dur + 0.03, () => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (freq2) osc.frequency.exponentialRampToValueAtTime(Math.max(20, freq2), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(dest || master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    });
  };

  /** One filtered noise-burst voice (hats, snares, claps, risers). */
  const noise = ({ dur = 0.05, gain = 0.1, type = 'lowpass', freq = 2000, freq2 = 0, q = 1, when = 0, attack = 0.003 }) => {
    const t0 = when || now();
    return voice(t0, t0 + dur + 0.03, () => {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (freq2) f.frequency.exponentialRampToValueAtTime(Math.max(20, freq2), t0 + dur);
      f.Q.value = q;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(f);
      f.connect(g);
      g.connect(master);
      src.start(t0);
      src.stop(t0 + dur + 0.03);
    });
  };

  /* ---- public voice API ------------------------------------------------------ */

  /**
   * The per-input blip: pitched by combo so mashing plays a melody. Called by the
   * integrator on every pad press (and keyboard tap).
   * @param {number} combo state.combo at press time
   * @param {number} [when] AudioContext seconds; defaults to now
   */
  const blip = (combo, when) => tone({
    freq: blipFreq(combo),
    type: 'triangle',
    dur: 0.07,
    gain: 0.14,
    attack: 0.002,
    when,
  });

  /** Generic plucked note — the scheduler's arpeggio and big-event chords run through this. */
  const note = (freq, when, opts = {}) => tone({
    freq,
    type: opts.type || 'triangle',
    dur: opts.dur ?? 0.16,
    gain: opts.gain ?? 0.08,
    attack: opts.attack ?? 0.005,
    when,
    dest: opts.dest || null,
  });

  /** Kick: sine pitch-drop 150 -> 45 Hz. */
  const kick = (when) => tone({ freq: 150, freq2: 45, type: 'sine', dur: 0.14, gain: 0.5, attack: 0.002, when });

  /** Hat: short highpassed noise tick. */
  const hat = (when) => noise({ dur: 0.035, gain: 0.09, type: 'highpass', freq: 7000, when });

  /** Snare: noise burst + short body tone. Returns true if any voice was spawned. */
  const snare = (when) => {
    const t0 = when ?? now();
    const burst = noise({ dur: 0.12, gain: 0.16, type: 'lowpass', freq: 2600, when: t0 });
    const body = tone({ freq: 190, freq2: 120, type: 'triangle', dur: 0.09, gain: 0.12, when: t0 });
    return burst || body;
  };

  /** Clap: three short bandpassed noise bursts. Returns true if any voice was spawned. */
  const clap = (when) => {
    const t0 = when ?? now();
    let any = false;
    for (let i = 0; i < 3; i++) {
      any = noise({ dur: 0.07, gain: 0.14, type: 'bandpass', freq: 1400, q: 1.4, when: t0 + i * 0.013 }) || any;
    }
    return any;
  };

  /**
   * The big-event sound (DESIGN.md "Spectacle: audio riser + chord"): a swelling noise
   * riser, a bright major chord as it peaks, then a clap on the hit. The integrator calls
   * this on big effects; it is the loudest thing in the mix, which is why the compressor
   * and the ceiling exist. Returns true if any voice was spawned.
   */
  const bigEvent = (when) => {
    const t0 = when ?? now();
    let any = noise({ dur: 0.75, gain: 0.16, type: 'lowpass', freq: 300, freq2: 7000, attack: 0.5, when: t0 });
    [440, 554.37, 659.25].forEach((f, i) => {
      any = tone({ freq: f, type: 'sine', dur: 0.6, gain: 0.09, attack: 0.02, when: t0 + 0.55 + i * 0.03 }) || any;
    });
    any = clap(t0 + 0.6) || any;
    return any;
  };

  /* ---- lifecycle -------------------------------------------------------------- */

  /**
   * Create (or resume) the AudioContext. Call from a user gesture — the splash tap.
   * @returns {boolean} true if audio is available
   */
  const unlock = () => {
    if (ctx) {
      if (ctx.state === 'suspended') {
        try { ctx.resume(); } catch { /* ignore */ }
      }
      return true;
    }
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) return false;
    try {
      ctx = new Ctor();
    } catch {
      return false; // autoplay policy or a browser without WebAudio: the game stays silent
    }
    loadPrefs();
    master = ctx.createGain();
    master.gain.value = muted ? 0 : volume;
    compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 12;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.18;
    master.connect(compressor);
    compressor.connect(ctx.destination);
    // one second of white noise, generated here — no sample files, ever
    const len = Math.max(1, Math.floor(ctx.sampleRate || 48000));
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate || 48000);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    if (ctx.state === 'suspended') {
      try { ctx.resume(); } catch { /* ignore */ }
    }
    return true;
  };

  const suspend = () => {
    if (ctx && ctx.state === 'running') {
      try { ctx.suspend(); } catch { /* ignore */ }
    }
  };

  const resume = () => {
    if (ctx && ctx.state === 'suspended') {
      try { ctx.resume(); } catch { /* ignore */ }
    }
  };

  const setMuted = (m) => {
    muted = !!m;
    if (master) {
      const t = now();
      try {
        master.gain.setTargetAtTime(muted ? 0 : volume, t, 0.015); // short ramp: no clicks
      } catch {
        master.gain.value = muted ? 0 : volume;
      }
    }
    savePref('mash.v1.muted', muted ? '1' : '0');
    return muted;
  };

  const toggleMute = () => setMuted(!muted);

  /**
   * Set the master gain. Clamped to [0, MASTER_CEILING] — the hard ceiling is not
   * negotiable, whatever the panel asks for.
   */
  const setVolume = (v) => {
    const n = Number(v);
    volume = clamp(Number.isFinite(n) ? n : 0, 0, MASTER_CEILING);
    if (master) {
      const t = now();
      try {
        master.gain.setTargetAtTime(muted ? 0 : volume, t, 0.01);
      } catch { /* ignore */ }
    }
    savePref('mash.v1.volume', volume);
    return volume;
  };

  /** Active voice count (pruned against the audio clock). */
  const voices = () => {
    live = live.filter((t) => t > now());
    return live.length;
  };

  return {
    // lifecycle
    unlock,
    suspend,
    resume,
    // state
    get context() { return ctx; },
    get master() { return master; },
    get compressor() { return compressor; },
    get muted() { return muted; },
    get volume() { return volume; },
    setMuted,
    toggleMute,
    setVolume,
    // voices
    blip,
    note,
    kick,
    hat,
    snare,
    clap,
    bigEvent,
    // introspection
    voices,
    get droppedVoices() { return droppedVoices; },
  };
}
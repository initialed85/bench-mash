/**
 * MASH — lookahead scheduler (ticket 5).
 *
 * "A Tale of Two Clocks" (https://css-2.info/blog/a-tale-of-two-clocks/): the WebAudio
 * clock is sample-accurate but JS can't wake up precisely; a coarse JS timer (25ms) wakes
 * up and schedules every note that falls inside the next 100ms of AudioContext time. The
 * audio clock drives playback; the JS timer only ever runs AHEAD of it, so a late timer
 * tick can never cause a missed or doubled note inside the horizon.
 *
 * The groove it drives (DESIGN.md "Audio"):
 *  - a random pentatonic arpeggio through one shared lowpass filter,
 *  - tempo 90 + hype * 90 BPM (eighth notes),
 *  - filter cutoff tied to hype (calm = muffled, hyped = bright),
 *  - kick on the beats, hat on the off-beats. Snare/clap are NOT in the groove: they fire
 *    on big events via synth.snare()/synth.clap()/synth.bigEvent(), which the integrator
 *    calls from the effects path.
 *
 * Testability contract: tick() is public and pure of wall time — it schedules against
 * AudioContext.currentTime, so tests drive it by advancing a mock clock. No timer is
 * installed until start() is called, and start()/stop() accept injected timer functions,
 * so nothing self-runs that a test (or the rAF loop in src/main.js) cannot control.
 */

import { state as liveState } from '../state.js';

/** Lookahead horizon in seconds (DESIGN.md "Audio": 100ms). */
export const HORIZON = 0.1;
/** JS timer wake cadence in ms (DESIGN.md "Audio": 25ms). */
export const TIMER_MS = 25;
/** Cap on steps scheduled per tick, so a throttled tab can't burst the graph. */
const MAX_STEPS_PER_TICK = 32;
/** If the audio clock has run this far past the next step, resync instead of catching up. */
const RESYNC_BEHIND = 0.2;

const BPM_MIN = 90;
const BPM_SPAN = 90; // tempo = 90 + hype * 90
const CUTOFF_MIN = 500; // Hz, at hype 0
const CUTOFF_MAX = 9000; // Hz, at hype 1
const ARP_ROOT = 220; // A3
const PENTATONIC = [0, 3, 5, 7, 10];
const STEP_DIV = 2; // one step = an eighth note
const STEPS_PER_BAR = 8; // eighths in a bar (4/4)

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * Build a scheduler.
 * @param {object} opts
 * @param {import('./synth.js').Synth} opts.synth   unlocked synth to schedule voices into
 * @param {() => {hype: number}} [opts.getState]   state reader; defaults to the live
 *        src/state.js singleton (hype). Tests pass their own.
 * @param {() => number} [opts.rng]                note-choice RNG; defaults to Math.random
 * @param {number} [opts.horizon]                  lookahead seconds; defaults to HORIZON
 * @param {(fn: Function, ms: number) => any} [opts.setTimer]
 * @param {(id: any) => void} [opts.clearTimer]
 */
export function createScheduler(opts = {}) {
  const synth = opts.synth;
  if (!synth) throw new Error('createScheduler needs a synth');
  const getState = opts.getState || (() => liveState);
  const rng = opts.rng || Math.random;
  const horizon = opts.horizon ?? HORIZON;
  const setTimer = opts.setTimer || ((fn, ms) => setInterval(fn, ms));
  const clearTimer = opts.clearTimer || ((id) => clearInterval(id));

  /** Next step's start time in AudioContext seconds; 0 = not yet anchored. */
  let nextTime = 0;
  let step = 0;
  let degree = 0;
  let timerId = null;
  /** @type {BiquadFilterNode|null} shared lowpass the arpeggio runs through */
  let arpBus = null;

  const hype = () => clamp01(getState().hype);

  /** Current tempo in BPM (90 + hype * 90). */
  const tempo = () => BPM_MIN + hype() * BPM_SPAN;

  /** Lazily build the arpeggio bus: filter -> gain -> synth master. */
  const ensureArpBus = () => {
    const c = synth.context;
    if (!c || !synth.master) return arpBus;
    if (arpBus) return arpBus;
    arpBus = c.createBiquadFilter();
    arpBus.type = 'lowpass';
    arpBus.frequency.value = CUTOFF_MIN + hype() * (CUTOFF_MAX - CUTOFF_MIN);
    arpBus.Q.value = 0.8;
    const g = c.createGain();
    g.gain.value = 0.9;
    arpBus.connect(g);
    g.connect(synth.master);
    return arpBus;
  };

  /** One eighth-note step: groove + one random pentatonic arpeggio note. */
  const playStep = (s, when) => {
    if (s % 4 === 0) synth.kick(when); // kick on the beats
    if (s % 4 === 2) synth.hat(when); // hat on the off-beats
    // random walk up the pentatonic, with the occasional octave leap
    degree = (degree + 1 + Math.floor(rng() * 3)) % PENTATONIC.length;
    const leap = rng() < 0.15 ? 12 : 0;
    const freq = ARP_ROOT * Math.pow(2, (PENTATONIC[degree] + leap) / 12);
    synth.note(freq, when, {
      dur: 0.16,
      gain: 0.07 + hype() * 0.03,
      dest: arpBus,
    });
  };

  /**
   * Schedule every step that falls inside [now, now + horizon). Pure of wall time: safe
   * to call from a rAF loop, a 25ms timer, or a test advancing a mock clock.
   * @returns {boolean} false when there is no unlocked AudioContext to schedule into
   */
  const tick = () => {
    const c = synth.context;
    if (!c || !synth.master) return false;
    ensureArpBus();
    const now = c.currentTime;
    // first tick, or the clock ran far ahead of us (throttled tab, suspended context):
    // resync instead of scheduling a burst of catch-up notes
    if (nextTime === 0 || nextTime < now - RESYNC_BEHIND) nextTime = now + 0.05;
    const spb = 60 / tempo() / STEP_DIV; // seconds per eighth note
    let scheduled = 0;
    while (nextTime < now + horizon && scheduled < MAX_STEPS_PER_TICK) {
      playStep(step, nextTime);
      step = (step + 1) % (STEPS_PER_BAR * 8);
      nextTime += spb;
      scheduled++;
    }
    // filter cutoff tied to hype — calm is muffled, hyped is bright
    const cutoff = CUTOFF_MIN + hype() * (CUTOFF_MAX - CUTOFF_MIN);
    arpBus.frequency.setTargetAtTime(cutoff, now, 0.08);
    return true;
  };

  /** Start the internal 25ms timer. Idempotent. The timer only ever calls tick(). */
  const start = () => {
    if (timerId !== null) return false;
    nextTime = 0;
    step = 0;
    timerId = setTimer(tick, TIMER_MS);
    return true;
  };

  /** Stop the internal timer. tick() stays callable from outside. */
  const stop = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  return {
    tick,
    start,
    stop,
    tempo,
    get running() { return timerId !== null; },
    get nextTime() { return nextTime; },
  };
}
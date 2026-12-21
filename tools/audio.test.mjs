/**
 * MASH — audio tests (ticket 5).
 *
 * Runs against the mock WebAudio graph in tools/stub.mjs (pattern borrowed from
 * bench-chroma-rush/tools/mockaudio.mjs). The contract this file protects, per the
 * ticket: scheduler timing is asserted against the MOCK's clock (ctx.advance +
 * ctx.log), never wall time — so these tests are deterministic and instant.
 *
 *   node --test tools/audio.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { installDom, installAudio } from './stub.mjs';
import {
  createSynth,
  blipFreq,
  rumble,
  MASTER_DEFAULT,
  MASTER_CEILING,
  MAX_VOICES,
} from '../src/audio/synth.js';
import { createScheduler, HORIZON, TIMER_MS } from '../src/audio/scheduler.js';

/* ---- fixtures ------------------------------------------------------------- */

/** Install DOM + a mock AudioContext global; restore both after the test. */
function audioFixture(t, domOpts = {}) {
  const dom = installDom(domOpts);
  const audio = installAudio();
  t.after(() => {
    audio.restore();
    dom.restore();
  });
  return { dom, ctx: audio.ctx };
}

/** Start an unlocked synth on the fixture's mock context. */
function unlockedSynth(t, domOpts) {
  const fx = audioFixture(t, domOpts);
  const synth = createSynth();
  assert.equal(synth.unlock(), true);
  return { ...fx, synth };
}

const startedOsc = (ctx, type) => ctx.log.started.filter((s) => s.kind === 'oscillator' && s.type === type);

/* ---- lifecycle & master bus ------------------------------------------------ */

test('unlock() creates the AudioContext lazily; nothing is built before it', (t) => {
  const { ctx } = audioFixture(t);
  const synth = createSynth();
  assert.equal(ctx.log.nodes.length, 0, 'no nodes may exist before unlock()');
  assert.equal(synth.unlock(), true);
  assert.equal(ctx.state, 'running');
  assert.ok(ctx.log.nodes.length > 0);
});

test('unlock() resumes a context left suspended', (t) => {
  const { ctx } = audioFixture(t);
  ctx.state = 'suspended';
  const synth = createSynth();
  synth.unlock();
  assert.equal(ctx.state, 'running');
});

test('master bus is masterGain -> DynamicsCompressor -> destination, gain modest by default', (t) => {
  const { ctx, synth } = unlockedSynth(t);
  const compressors = ctx.log.nodes.filter((n) => n.kind === 'compressor');
  assert.equal(compressors.length, 1, 'exactly one compressor on the master bus');
  // the sink is not a logged node, so check the chain by connection kinds
  assert.ok(
    ctx.log.connections.some((c) => c.from === 'gain' && c.to === 'compressor'),
    'master gain feeds the compressor',
  );
  assert.ok(
    ctx.log.connections.some((c) => c.from === 'compressor' && c.to === 'destination'),
    'compressor feeds the destination',
  );
  assert.equal(synth.master.gain.value, MASTER_DEFAULT, 'default master gain is modest (0.25)');
});

test('volume is hard-capped at the ceiling, whatever the panel asks for', (t) => {
  const { synth } = unlockedSynth(t);
  assert.equal(synth.setVolume(0.4), 0.4);
  assert.equal(synth.setVolume(99), MASTER_CEILING, 'ceiling is not negotiable');
  assert.equal(synth.setVolume(-5), 0);
  assert.ok(synth.master.gain.value <= MASTER_CEILING);
});

test('without WebAudio the synth stays silent and never throws', (t) => {
  const dom = installDom();
  t.after(() => dom.restore());
  delete globalThis.AudioContext;
  delete globalThis.webkitAudioContext;
  const synth = createSynth();
  assert.equal(synth.unlock(), false);
  assert.equal(synth.blip(3), false);
  assert.equal(synth.kick(), false);
  assert.equal(synth.bigEvent(), false);
  const sched = createScheduler({ synth, getState: () => ({ hype: 0.5 }) });
  assert.equal(sched.tick(), false, 'tick is a no-op without a context');
  sched.start();
  sched.stop(); // safe with no context
});

/* ---- voices ----------------------------------------------------------------- */

test('voice budget: at most 16 concurrent voices; extras are dropped, never queued', (t) => {
  const { ctx, synth } = unlockedSynth(t);
  for (let i = 0; i < 40; i++) synth.blip(i);
  assert.equal(ctx.log.started.length, MAX_VOICES, 'only 16 voices may start');
  assert.equal(synth.voices(), MAX_VOICES);
  assert.ok(synth.droppedVoices >= 40 - MAX_VOICES, 'the rest are counted as dropped');
  // once the blips have expired the budget frees up again
  ctx.advance(0.5);
  assert.equal(synth.voices(), 0);
  assert.equal(synth.blip(0), true);
  assert.equal(ctx.log.started.length, MAX_VOICES + 1);
});

test('blips are pitched by combo: a pentatonic melody that loops, not a honk', () => {
  const freqs = Array.from({ length: 8 }, (_, i) => blipFreq(i));
  // up the scale, then back down — no octave leaps, nothing out of earshot
  for (let i = 1; i <= 4; i++) assert.ok(freqs[i] > freqs[i - 1], `rising at ${i}`);
  for (let i = 5; i <= 7; i++) assert.ok(freqs[i] < freqs[i - 1], `falling at ${i}`);
  // every step sits on the minor-pentatonic grid over A4
  for (const f of freqs) {
    assert.ok(f >= 440 && f <= 440 * Math.pow(2, 10 / 12) + 1e-6);
    const semis = Math.round(12 * Math.log2(f / 440));
    assert.ok([0, 3, 5, 7, 10].includes(semis), `${f}Hz is not pentatonic`);
  }
  // mashing loops the melody instead of climbing forever
  assert.equal(blipFreq(8), blipFreq(0));
  assert.equal(blipFreq(13), blipFreq(5));
  // odd inputs stay sane
  assert.equal(blipFreq(-1), blipFreq(7));
  assert.ok(Number.isFinite(blipFreq(2.7)));
  assert.ok(Number.isFinite(blipFreq(NaN)));
});

test('kick is a sine pitch-drop; hat/snare/clap/bigEvent are generated noise + tone', (t) => {
  const { ctx, synth } = unlockedSynth(t);

  synth.kick(0.5);
  const kicks = startedOsc(ctx, 'sine');
  assert.equal(kicks.length, 1);
  assert.equal(kicks[0].time, 0.5);
  // the pitch drop lives in the automation log (the mock's started.freq reflects the
  // last ramp value, not the start value)
  const kickFreqAuto = ctx.log.automation.filter((a) => a.node === 'oscillator' && a.name === 'frequency');
  assert.ok(kickFreqAuto.some((a) => a.kind === 'expRamp' && a.value === 45), 'kick drops to 45Hz');
  assert.ok(kickFreqAuto.some((a) => a.kind === 'setValueAtTime' && a.value === 150), 'kick starts at 150Hz');

  synth.hat(1);
  assert.ok(ctx.log.started.some((s) => s.kind === 'bufferSource' && s.time === 1), 'hat is a noise burst');
  assert.ok(
    ctx.log.nodes.some((n) => n.kind === 'biquad' && n.type === 'highpass'),
    'hat is filtered',
  );

  const beforeSnare = ctx.log.started.length;
  synth.snare(2);
  const snareParts = ctx.log.started.slice(beforeSnare);
  assert.ok(snareParts.some((s) => s.kind === 'bufferSource'), 'snare has noise');
  assert.ok(snareParts.some((s) => s.kind === 'oscillator' && s.type === 'triangle'), 'snare has a body tone');

  const beforeClap = ctx.log.started.length;
  synth.clap(3);
  assert.equal(
    ctx.log.started.slice(beforeClap).filter((s) => s.kind === 'bufferSource').length,
    3,
    'clap is three noise bursts',
  );

  const beforeBig = ctx.log.started.length;
  synth.bigEvent(4);
  const big = ctx.log.started.slice(beforeBig);
  assert.ok(big.some((s) => s.kind === 'bufferSource'), 'big event has a riser');
  assert.ok(
    big.filter((s) => s.kind === 'oscillator' && s.type === 'sine').length >= 3,
    'big event peaks in a chord',
  );
});

/* ---- mute + persistence ------------------------------------------------------ */

test('mute silences the master bus and stops voice creation; it persists under mash.v1.*', (t) => {
  const { ctx, dom, synth } = unlockedSynth(t);
  synth.setMuted(true);
  assert.equal(synth.muted, true);
  assert.equal(dom.localStorage.getItem('mash.v1.muted'), '1');
  assert.ok(
    ctx.log.automation.some((a) => a.node === 'gain' && a.name === 'gain' && a.kind === 'setTarget' && a.value === 0),
    'master gain ramps to 0',
  );
  // muted: no voices are created at all — cheaper than muting a running graph
  const before = ctx.log.started.length;
  assert.equal(synth.blip(2), false);
  assert.equal(synth.kick(), false);
  assert.equal(ctx.log.started.length, before);

  // a second synth reads the preference back on unlock
  const synth2 = createSynth();
  synth2.unlock();
  assert.equal(synth2.muted, true);

  // unmute restores sound and persists
  synth2.setMuted(false);
  assert.equal(dom.localStorage.getItem('mash.v1.muted'), '0');
  assert.equal(synth2.blip(2), true);
});

test('volume persists under mash.v1.volume and survives a fresh synth', (t) => {
  const { dom, synth } = unlockedSynth(t);
  synth.setVolume(0.4);
  assert.equal(dom.localStorage.getItem('mash.v1.volume'), '0.4');
  const synth2 = createSynth();
  synth2.unlock();
  assert.equal(synth2.volume, 0.4);
});

test('works with storage blocked: no throw, defaults intact, sound unaffected', (t) => {
  const dom = installDom({});
  const audio = installAudio();
  t.after(() => { audio.restore(); dom.restore(); });
  // block storage the hard way: access and calls both throw
  dom.localStorage.setItem = () => { throw new Error('blocked'); };
  dom.localStorage.getItem = () => { throw new Error('blocked'); };
  const synth = createSynth();
  assert.equal(synth.unlock(), true, 'unlock does not need storage');
  assert.equal(synth.muted, false, 'defaults intact with no readable prefs');
  assert.equal(synth.volume, MASTER_DEFAULT);
  assert.equal(synth.blip(1), true);
  assert.doesNotThrow(() => synth.setMuted(true));
  assert.doesNotThrow(() => synth.setVolume(0.3));
  synth.setMuted(false);
  assert.equal(synth.blip(2), true);
});

/* ---- scheduler: timing against the mock's clock -------------------------------- */

test('scheduler lands notes on the eighth-note grid, inside the lookahead horizon', (t) => {
  const { ctx, synth } = unlockedSynth(t);
  const sched = createScheduler({ synth, getState: () => ({ hype: 0 }), rng: () => 0.5 });
  const spb = 60 / 90 / 2; // 1/3 s per eighth at 90 BPM
  const arpTimes = [];
  let firstTickNow = null;

  for (let i = 0; i < 180; i++) { // 3 simulated seconds in 1/60 steps
    ctx.advance(1 / 60);
    const now = ctx.currentTime;
    if (firstTickNow === null) firstTickNow = now;
    const before = ctx.log.started.length;
    assert.equal(sched.tick(), true);
    const fresh = ctx.log.started.slice(before);
    for (const s of fresh) {
      // nothing may be scheduled beyond the 100ms horizon
      assert.ok(s.time <= now + HORIZON + 1e-9, `scheduled ${s.time}s beyond horizon at ${now}s`);
      if (s.kind === 'oscillator' && s.type === 'triangle') arpTimes.push(s.time);
    }
  }

  assert.ok(arpTimes.length >= 8, `expected a stream of arpeggio notes, got ${arpTimes.length}`);
  // the grid: consecutive arpeggio notes are exactly one eighth note apart
  for (let i = 1; i < arpTimes.length; i++) {
    const gap = arpTimes[i] - arpTimes[i - 1];
    assert.ok(Math.abs(gap - spb) < 1e-9, `gap ${gap} != eighth note ${spb}`);
  }
  // first note anchored just ahead of the first tick (resync offset), inside the horizon
  assert.ok(Math.abs(arpTimes[0] - (firstTickNow + 0.05)) < 1e-9);
  assert.ok(arpTimes[0] <= firstTickNow + HORIZON + 1e-9);
  // the groove rides along: kicks (sine) and hats (noise) are scheduled too
  assert.ok(startedOsc(ctx, 'sine').length > 0, 'kick groove present');
  assert.ok(ctx.log.started.some((s) => s.kind === 'bufferSource'), 'hat groove present');
});

test('tempo follows hype: 90 BPM calm, 180 BPM hyped', (t) => {
  const run = (hypeV) => {
    const { ctx, synth } = unlockedSynth(t);
    const sched = createScheduler({ synth, getState: () => ({ hype: hypeV }), rng: () => 0.5 });
    const times = [];
    for (let i = 0; i < 240; i++) { // 4 simulated seconds
      ctx.advance(1 / 60);
      const before = ctx.log.started.length;
      sched.tick();
      for (const s of ctx.log.started.slice(before)) {
        if (s.kind === 'oscillator' && s.type === 'triangle') times.push(s.time);
      }
    }
    return times;
  };
  const calm = run(0);
  const hyped = run(1);
  const meanGap = (xs) => {
    let g = 0;
    for (let i = 1; i < xs.length; i++) g += xs[i] - xs[i - 1];
    return g / (xs.length - 1);
  };
  assert.ok(Math.abs(meanGap(calm) - 1 / 3) < 1e-6, `calm gap ${meanGap(calm)} != 1/3 s`);
  assert.ok(Math.abs(meanGap(hyped) - 1 / 6) < 1e-6, `hyped gap ${meanGap(hyped)} != 1/6 s`);
  assert.ok(hyped.length > calm.length * 1.8, 'hyped groove is nearly twice as dense');
});

test('scheduler.tempo() reports 90 + hype * 90 BPM', (t) => {
  const { synth } = unlockedSynth(t);
  const read = (hypeV) => createScheduler({ synth, getState: () => ({ hype: hypeV }) }).tempo();
  assert.equal(read(0), 90);
  assert.equal(read(0.5), 135);
  assert.equal(read(1), 180);
  assert.equal(read(5), 180, 'hype is clamped');
});

test('arp filter cutoff tracks hype: muffled when calm, bright when hyped', (t) => {
  const cutoffFor = (hypeV) => {
    const { ctx, synth } = unlockedSynth(t);
    const sched = createScheduler({ synth, getState: () => ({ hype: hypeV }) });
    ctx.advance(0.05);
    sched.tick();
    const targets = ctx.log.automation.filter(
      (a) => a.node === 'biquad' && a.name === 'frequency' && a.kind === 'setTarget',
    );
    assert.ok(targets.length > 0, 'cutoff automation was recorded');
    return Math.max(...targets.map((a) => a.value));
  };
  const calm = cutoffFor(0);
  const mid = cutoffFor(0.5);
  const hyped = cutoffFor(1);
  assert.ok(Math.abs(calm - 500) < 1e-6);
  assert.ok(Math.abs(hyped - 9000) < 1e-6);
  assert.ok(mid > calm && hyped > mid, 'cutoff rises with hype');
});

test('start() installs the 25ms timer, stop() clears it; tick() stays externally drivable', (t) => {
  const { ctx, synth } = unlockedSynth(t);
  const installed = [];
  const cleared = [];
  const sched = createScheduler({
    synth,
    getState: () => ({ hype: 0 }),
    setTimer: (fn, ms) => { installed.push({ fn, ms }); return installed.length; },
    clearTimer: (id) => { cleared.push(id); },
  });
  assert.equal(sched.running, false);
  assert.equal(sched.start(), true);
  assert.equal(sched.running, true);
  assert.equal(installed.length, 1);
  assert.equal(installed[0].ms, TIMER_MS, 'timer wakes every 25ms');
  assert.equal(typeof installed[0].fn, 'function');

  // the installed timer drives the same tick(): it schedules against the mock clock
  ctx.advance(0.02);
  installed[0].fn();
  assert.ok(ctx.log.started.length > 0);

  // start() is idempotent
  assert.equal(sched.start(), false);
  assert.equal(installed.length, 1);

  sched.stop();
  assert.equal(sched.running, false);
  assert.deepEqual(cleared, [1]);

  // tick() remains callable from outside after stop() — the rAF-loop integration path
  ctx.advance(0.02);
  assert.equal(sched.tick(), true);
});

test('a stalled clock resyncs instead of bursting catch-up notes', (t) => {
  const { ctx, synth } = unlockedSynth(t);
  const sched = createScheduler({ synth, getState: () => ({ hype: 0 }) });
  ctx.advance(0.02);
  sched.tick(); // anchor the grid
  ctx.advance(5); // tab was throttled / context suspended for 5 simulated seconds
  const before = ctx.log.started.length;
  sched.tick();
  const fresh = ctx.log.started.slice(before);
  assert.ok(fresh.length <= 4, `resync scheduled ${fresh.length} voices, expected a small batch`);
  for (const s of fresh) assert.ok(s.time >= ctx.currentTime - 1e-9, 'no notes in the past after resync');
});

/* ---- haptics -------------------------------------------------------------------- */

test('rumble fires dual-rumble where supported and is silent otherwise', (t) => {
  const dom = installDom();
  t.after(() => dom.restore());
  const nav = globalThis.navigator;

  // a pad with a vibrationActuator
  const calls = [];
  const pad = {
    vibrationActuator: {
      playEffect: (name, o) => { calls.push({ name, o }); return Promise.resolve(); },
    },
  };
  nav.getGamepads = () => [pad];
  assert.equal(rumble({ duration: 200, strong: 0.9, weak: 0.5 }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'dual-rumble');
  assert.equal(calls[0].o.duration, 200);
  assert.equal(calls[0].o.strongMagnitude, 0.9);
  assert.equal(calls[0].o.weakMagnitude, 0.5);

  // pads without an actuator (or null entries): silent, no throw
  nav.getGamepads = () => [{}, null];
  assert.equal(rumble(), false);

  // an actuator that throws: swallowed
  nav.getGamepads = () => [{ vibrationActuator: { playEffect: () => { throw new Error('nope'); } } }];
  assert.equal(rumble(), false);

  // no gamepads at all
  nav.getGamepads = () => [];
  assert.equal(rumble(), false);

  // getGamepads itself missing: still silent
  delete nav.getGamepads;
  assert.equal(rumble(), false);
});
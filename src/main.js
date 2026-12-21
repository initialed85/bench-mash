/**
 * MASH — boot.
 *
 * Scaffold only: create the renderer, run the frame loop, prove the page is alive. The show
 * itself (effect model, particles, emoji, audio, panel) lands in tickets 4-9; this file's job is
 * to own boot + lifecycle so those tickets have somewhere to plug in.
 *
 * DESIGN.md "Architecture" gives src/main.js: boot, lifecycle, rAF loop, visibility/resize
 * handling, wiring. Everything here is deliberately small.
 */
import * as THREE from '../vendor/three.module.min.js';
import { state } from './state.js';
import { createQuality } from './render/quality.js';
import { createParticleBuffers, syncParticles } from './render/particles.js';
import { buildSceneGraph, pushToGpu, applyQuality, worldWidthFor, WORLD_HEIGHT } from './render/three-scene.js';
import { shakeOffset, warpStretch, zoomPulse } from './render/camera-fx.js';

const canvas = document.getElementById('stage');
const splash = document.getElementById('splash');

/* Perf budget (DESIGN.md): never hand the GPU more pixels than it can push at 45fps on a
 * mid-range tablet. The clamp now lives in the quality governor (src/render/quality.js) so the
 * ceiling and the adaptive step-down are one policy rather than two; this is only the boot log's
 * reference for what the device *could* have been given. */
const MAX_DPR = 2;

let renderer;
const clearColor = new THREE.Color();
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,          /* additive particles hide aliasing; MSAA costs fill rate */
    alpha: false,
    powerPreference: 'high-performance',
  });
} catch (err) {
  /* No WebGL (old kiosk, blocked GPU, headless without a swiftshader build). Say so once and
   * leave the page alive rather than throwing out of the module. Showing the user something
   * better than a frozen splash is ticket 9's graceful-degradation pass. */
  console.warn('MASH: WebGL unavailable, show cannot start:', err);
}

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
camera.position.set(0, 0, 6);

/* ---- render wiring (ticket 5) ------------------------------------------------
 *
 * The scene graph replaces the placeholder clear colour: wash, starfield, one instanced particle
 * mesh, one instanced emoji mesh, and a flash overlay. Five renderables, whatever the show does —
 * that is the draw-call budget DESIGN.md sets, and it does not move when an effect kind is added.
 *
 * `model` is #4's effect model. It is not imported here on purpose: ticket 4 owns
 * src/effects/model.js and has not landed it, and a hard import of a file that does not exist would
 * break the page for everyone. `setModel()` is the seam — #4's integration calls it with the model
 * and particles start drawing without this file changing again.
 */
const buffers = createParticleBuffers();
let graph = null;
let model = null;
let quality = createQuality({ devicePixelRatio: window.devicePixelRatio || 1, state });

/* Hoisted scratch: the frame loop allocates nothing, so the shake offset and the view extents are
 * written into these rather than returned fresh each frame. */
const shakeOut = { x: 0, y: 0 };
const view = { worldWidth: WORLD_HEIGHT, worldHeight: WORLD_HEIGHT };

try {
  graph = buildSceneGraph({ buffers, rng: null });
} catch (err) {
  console.warn('MASH: scene graph unavailable, show cannot start:', err);
}

/** #4's integration point: hand the model over and the renderer starts drawing its particles. */
function setModel(next) {
  model = next || null;
}

/** The quality governor's read surface, for #9's smoke test and the debug panel. */
function stats() {
  const s = quality.stats();
  return { particles: buffers.counts.particles, emoji: buffers.counts.emoji, frames, ...s };
}

/** Frames rendered since boot — the loop's heartbeat, read by the headless smoke test. */
let frames = 0;
let running = false;
let last = 0;

function resize() {
  /* the resize listener is installed unconditionally, so it can fire when the renderer never
   * existed — bail before touching it. */
  if (!renderer) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  /* The DPR comes from the governor, not from the device: a hot tablet gets fewer pixels even if
   * its screen is a 3x panel. `Math.min(..., MAX_DPR)` still applies inside quality.js. */
  renderer.setPixelRatio(quality.dpr);
  renderer.setSize(w, h, false);
  view.worldWidth = worldWidthFor(w / h);
  view.worldHeight = WORLD_HEIGHT;
  applyQuality(graph, renderer, quality.quality, quality.dpr, { width: w, height: h });
}

function frame(now) {
  if (!running) return;

  /* `last` is 0 on the first frame after a start/stop, which would make dt the whole uptime. Clamp
   * it here rather than in the governor so every consumer sees the same bounded dt (#4's model
   * clamps its own to [0,100]ms for the same reason). */
  const dtMs = last ? Math.min(now - last, 100) : 16.7;
  last = now;
  frames++;

  /* Frame order, agreed with #4 and pinned in their ticket: sample frame time first, so the model's
   * liveCap and the DPR clamp both reflect *this* frame's measurement rather than the last one's.
   * One `t` is shared with everything below so shake, warp and the flash governor cannot disagree
   * about what time it is. */
  quality.sample(dtMs);

  if (graph) {
    /* #4's model integrates motion and life; the renderer only compacts and draws. Absent a model
     * there is nothing to draw and the wash and starfield still animate. */
    if (model) {
      if (typeof model.update === 'function') model.update(dtMs, now);
      syncParticles(model, buffers, { liveCap: model.liveCap, view });
      pushToGpu(graph, buffers.counts);
    }

    /* Camera modulation. Shake is exactly zero in calm mode (photosensitivity), and the warp
     * uniform scales the starfield with hype — both pure functions of injected state. */
    shakeOffset(state, now, shakeOut);
    camera.position.x = shakeOut.x;
    camera.position.y = shakeOut.y;
    camera.fov = 60 * zoomPulse(state, now - (state.lastInputAt || 0));
    camera.updateProjectionMatrix();
    graph.stars.scale.setScalar(1 + warpStretch(state.hype) * 0.35);

    renderer.render(graph.scene, camera);
  } else {
    /* Degrade, don't die: keep the loop's heartbeat alive so "is it running?" still has an answer
     * when there is no scene to draw. setHSL asks for sRGB because the renderer's working space is
     * linear-sRGB, which would lift a lightness of 0.06 to something visibly grey-brown. The Color
     * is hoisted: allocating one per frame is 60 garbage objects a second for nothing. */
    const t = now / 1000;
    clearColor.setHSL((t * 0.02) % 1, 0.55, 0.06 + state.hype * 0.04, THREE.SRGBColorSpace);
    renderer.setClearColor(clearColor, 1);
    renderer.render(scene, camera);
  }

  requestAnimationFrame(frame);
}

function start() {
  if (running || !renderer) return;
  running = true;
  last = 0;
  requestAnimationFrame(frame);
}

function stop() {
  running = false;
}

/* ---- lifecycle ---------------------------------------------------------- */

window.addEventListener('resize', resize);
window.addEventListener('orientationchange', resize);

/* A hidden tab renders nothing: saves battery and heat on a tablet that gets set down. The hype
 * decay pause and the audio suspend belong to tickets 7 and 9 — this only stops the loop. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop();
  else start();
});

/* ---- splash -------------------------------------------------------------
 * One tap: browsers require a user gesture for both fullscreen and audio, so the overlay is the
 * honest gesture. src/ui/splash.js (ticket 8) replaces this with the real splash behaviour.
 */
function dismissSplash() {
  if (!splash || splash.dataset.dismissed) return;
  splash.dataset.dismissed = '1';
  splash.classList.add('gone');
  /* iOS Safari has no Fullscreen API and Chrome rejects it outside a gesture — best effort,
   * never allowed to stop the show. */
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req) {
    try {
      const p = req.call(el);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* unsupported or refused: fine */ }
  }
  setTimeout(() => { if (splash.parentNode) splash.parentNode.removeChild(splash); }, 400);
}

window.addEventListener('pointerdown', dismissSplash, { passive: true });
window.addEventListener('keydown', dismissSplash);
window.addEventListener('touchstart', dismissSplash, { passive: true });

/* ---- boot --------------------------------------------------------------- */

if (renderer) {
  resize();
  start();
  console.log('MASH booted', { three: THREE.REVISION, frames, dpr: Math.min(window.devicePixelRatio || 1, MAX_DPR) });
}

/* Debug hook for the headless smoke test (tools/smoke.mjs) and for poking at the show from a
 * console. Kept tiny on purpose: state and the loop's heartbeat, nothing else. */
window.__MASH__ = { state, scene, camera, setModel, stats, get renderer() { return renderer; }, get frames() { return frames; }, get running() { return running; } };

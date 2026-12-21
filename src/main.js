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

const canvas = document.getElementById('stage');
const splash = document.getElementById('splash');

/* Perf budget (DESIGN.md): never hand the GPU more pixels than it can push at 45fps on a
 * mid-range tablet. Ticket 5's adaptive quality steps this down further from measured frame
 * time — never from the device model. */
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
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
  renderer.setSize(w, h, false);
}

function frame(now) {
  if (!running) return;
  last = now;
  frames++;
  const t = now / 1000;

  /* Placeholder visual: a slowly drifting clear colour. It exists so "is the loop running?" has
   * an observable answer before the effect model lands; the real background is ticket 5.
   *
   * setHSL's colourSpace defaults to the renderer's *working* space (linear-sRGB), which lifts a
   * lightness of 0.06 to something visibly grey-brown; ask for sRGB so the number means what the
   * CSS says. The Color is hoisted out of the loop: allocating one per frame is 60 garbage
   * objects a second for no reason. */
  clearColor.setHSL((t * 0.02) % 1, 0.55, 0.06 + state.hype * 0.04, THREE.SRGBColorSpace);
  renderer.setClearColor(clearColor, 1);
  renderer.render(scene, camera);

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
window.__MASH__ = { state, scene, camera, get renderer() { return renderer; }, get frames() { return frames; }, get running() { return running; } };

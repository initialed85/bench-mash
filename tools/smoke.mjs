/**
 * MASH — headless smoke + performance verification (ticket 8).
 *
 *   node tools/smoke.mjs            full run (~3-4 min)
 *   node tools/smoke.mjs --quick    dev iteration: 100 inputs, 10s soak (~40s)
 *
 * What it proves (DESIGN.md "Testing strategy" 2-4, acceptance 3/4/9/10):
 *
 *   boot          page loads with ZERO console errors/pageerrors and the canvas holds a real
 *                 webgl2 context (SwiftShader in headless — verified, not assumed).
 *   inputs        500 synthetic inputs raise the active particle count AND the hype meter
 *                 (both read through the __MASH__ hook).
 *   soak          60s of scripted mashing: PASS if fps >= 45 sustained, OR the adaptive quality
 *                 scalar demonstrably steps down. Either outcome passes; which one is recorded.
 *   hidden        a hidden tab stops the render loop (visibilitychange) and it resumes on return.
 *   memory        10k input events with no JS-heap growth after forced GC (CDP + performance.memory).
 *   gestures      suppression verified statically (viewport meta, CSS, gesturestart listener) and
 *                 behaviourally at 390x844 + 1024x768 in both orientations, touch-emulated:
 *                 a multi-touch mash must not scroll, zoom, select text or pull-to-refresh.
 *
 * Browser: local playwright + the cached chromium (SwiftShader gives real webgl2). The
 * chromium.dev cluster service is the fallback of last resort and is not needed.
 *
 * Exit code 0 = every check passed, 1 = at least one failed. Warnings are printed, never fatal.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  launch, startServer, watchErrors, bootPage, dismissSplash, startMash, waitMashDone,
  snapshot, sleep,
} from './pw.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const QUICK = process.argv.includes('--quick');
const SOAK_MS = QUICK ? 10_000 : 60_000;
const INPUT_COUNT = QUICK ? 100 : 500;
const MEMORY_EVENTS = 10_000;
const FPS_FLOOR = 45;
/* Heap growth budget for the 10k-event burst. The steady loop is zero-allocation by contract
 * (main.js header); per-event objects are the router's published, GC-able contract, so after a
 * forced GC the growth should be noise. 2MB is generous headroom, not a target. */
const HEAP_GROWTH_BUDGET_BYTES = 2 * 1024 * 1024;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(24)} ${detail}`);
}

/* -------------------------------------------------------------------------------------------- */

async function main() {
  console.log(`MASH smoke — ${QUICK ? 'QUICK' : 'full'} run, soak ${SOAK_MS / 1000}s`);

  const server = await startServer(Number(process.env.MASH_SMOKE_PORT) || 8797);
  console.log(`  dev server: ${server.url}`);
  const { browser, executablePath } = await launch();
  console.log(`  chromium:   ${executablePath}`);

  const bag = { errors: [], warnings: [] };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  watchErrors(page, bag);

  try {
    /* ---- boot -------------------------------------------------------------------------------- */
    await bootPage(page, `${server.url}/?seed=1234`);
    const gl = await page.evaluate(() => {
      const M = window.__MASH__;
      const canvas = document.getElementById('stage');
      const ctx = canvas && canvas.getContext('webgl2');
      let rendererString = null;
      if (ctx) {
        const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
        rendererString = dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER);
      }
      return {
        hasRenderer: !!M.renderer,
        isWebGL2: !!(M.renderer && M.renderer.capabilities && M.renderer.capabilities.isWebGL2),
        canvasCtx: ctx ? ctx.constructor.name : null,
        rendererString,
      };
    });
    await page.waitForFunction(() => window.__MASH__.frames > 3, null, { timeout: 10000 });
    await dismissSplash(page);
    const bootSnap = await snapshot(page);
    record('boot', bootSnap.frames > 3 && bootSnap.running === true,
      `frames=${bootSnap.frames} running=${bootSnap.running} seed=${bootSnap.seed}`);
    record('webgl2', gl.isWebGL2 && gl.canvasCtx === 'WebGL2RenderingContext',
      `${gl.canvasCtx || 'none'} via ${gl.rendererString || '?'}`);

    /* ---- 500 synthetic inputs: particles + hype must rise ------------------------------------ */
    /* Sample the particle count DURING the run: a burst's sprites live ~0.4-1.4s, so an
     * end-of-run snapshot can legitimately catch zero of them alive (observed: 48->0 on a
     * passing run). The peak during mashing is the honest "inputs raise the count" signal. */
    const before = await snapshot(page);
    await startMash(page, { count: INPUT_COUNT, intervalMs: 60, pointerEvery: 3 });
    let peakParticles = before.particles;
    let after = before;
    const inputDeadline = Date.now() + (INPUT_COUNT / 1000) * 60 * 1000 + 60_000;
    while (Date.now() < inputDeadline) {
      after = await snapshot(page);
      peakParticles = Math.max(peakParticles, after.particles);
      if (await page.evaluate(() => !!window.__mashDrive.finished)) break;
      await sleep(200);
    }
    record('inputs',
      peakParticles > before.particles && after.hype > before.hype && after.combo > 0,
      `${INPUT_COUNT} inputs: particles peak ${peakParticles} (baseline ${before.particles}), ` +
      `hype ${before.hype.toFixed(3)}->${after.hype.toFixed(3)}, combo=${after.combo}`);

    /* ---- soak: fps >= 45 OR adaptive quality steps down -------------------------------------- */
    const soakStart = await snapshot(page);
    const wallStart = Date.now();
    const trajectory = [];
    const soakTimer = setInterval(() => {
      snapshot(page).then((s) => trajectory.push(s)).catch(() => { /* page busy */ });
    }, 5000);
    await startMash(page, { count: Math.ceil(SOAK_MS / 80), intervalMs: 80, pointerEvery: 2 });
    await waitMashDone(page, SOAK_MS + 60_000);
    clearInterval(soakTimer);
    const wallMs = Date.now() - wallStart;
    const soakEnd = await snapshot(page);
    const fps = (soakEnd.frames - soakStart.frames) / (wallMs / 1000);
    const minQuality = Math.min(...[...trajectory, soakEnd].map((s) => s.quality));
    const dprTransitions = soakEnd.dprTransitions - soakStart.dprTransitions;
    const fpsPass = fps >= FPS_FLOOR;
    const stepDown = minQuality <= 0.9 || dprTransitions > 0;
    const outcome = fpsPass
      ? `sustained fps ${fps.toFixed(1)} >= ${FPS_FLOOR}`
      : stepDown
        ? `adaptive step-down: quality -> ${minQuality.toFixed(2)}, dpr transitions ${dprTransitions}`
        : `NEITHER: fps ${fps.toFixed(1)} < ${FPS_FLOOR} and quality never stepped (min ${minQuality.toFixed(2)})`;
    record('soak', fpsPass || stepDown,
      `${outcome} over ${(wallMs / 1000).toFixed(0)}s ` +
      `(hype ${soakEnd.hype.toFixed(2)}, particles ${soakEnd.particles}, ema ${soakEnd.emaMs.toFixed(1)}ms)`);

    /* ---- hidden tab stops the loop ----------------------------------------------------------- */
    await hiddenCheck(page, context);

    /* ---- 10k events, no heap growth ---------------------------------------------------------- */
    await memoryCheck(page, context);

    /* ---- gesture suppression ---------------------------------------------------------------- */
    gestureStaticCheck();
    await gestureBehaviourCheck(server, browser);
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }

  /* Console errors are judged at the END: any phase may have produced one. */
  record('console', bag.errors.length === 0,
    bag.errors.length === 0 ? 'zero errors across the whole run' : `${bag.errors.length}: ${bag.errors.join(' | ')}`);
  if (bag.warnings.length > 0) {
    console.log(`  note  ${bag.warnings.length} warning(s) (non-fatal):`);
    for (const w of bag.warnings.slice(0, 6)) console.log(`        ${w}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''));
  process.exitCode = failed.length > 0 ? 1 : 0;
}

/* -------------------------------------------------------------------------------------------- */
/* hidden tab                                                                                  */

async function hiddenCheck(page, context) {
  let emulated = false;
  const other = await context.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  await sleep(600);

  if (!(await page.evaluate(() => document.hidden))) {
    /* Headless did not flip visibility across tabs — emulate the exact platform surface the app
     * reads (document.hidden + a visibilitychange event) and say so in the detail. */
    emulated = true;
    await page.evaluate(() => {
      window.__forceHidden = true;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__forceHidden });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__forceHidden ? 'hidden' : 'visible') });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
  }

  const hiddenA = await snapshot(page);
  await sleep(1200);
  const hiddenB = await snapshot(page);
  const frozen = hiddenB.frames === hiddenA.frames && hiddenA.running === false;

  /* Back to front: the loop must resume. */
  await page.bringToFront();
  if (emulated) {
    await page.evaluate(() => {
      window.__forceHidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }
  await sleep(400);
  const resumedA = await snapshot(page);
  await sleep(800);
  const resumedB = await snapshot(page);
  const resumed = resumedB.running === true && resumedB.frames > resumedA.frames;
  await other.close().catch(() => {});

  record('hidden', frozen && resumed,
    `${emulated ? 'emulated visibility (headless tab-flip unavailable); ' : ''}` +
    `while hidden: running=${hiddenA.running}, frames frozen (${hiddenA.frames}==${hiddenB.frames}); ` +
    `after resume: running=${resumedB.running}, frames ${resumedA.frames}->${resumedB.frames}`);
}

/* -------------------------------------------------------------------------------------------- */
/* memory: 10k events, forced GC before/after                                                  */

async function memoryCheck(page, context) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.enable');
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(400);
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(200);
    return page.evaluate(() => performance.memory.usedJSHeapSize);
  };

  /* Warm + settle: quiet beat so ambient attract-mode spawns drain, then two GCs. */
  await sleep(1500);
  const before = await heap();
  const framesBefore = (await snapshot(page)).frames;

  await startMash(page, { count: MEMORY_EVENTS, intervalMs: 1, pointerEvery: 0 });
  await waitMashDone(page, MEMORY_EVENTS * 4 + 90_000);
  await sleep(2000); /* let the last spawns integrate and decay a beat */
  const framesAfter = (await snapshot(page)).frames;
  const after = await heap();

  const growth = after - before;
  record('memory', growth <= HEAP_GROWTH_BUDGET_BYTES && framesAfter > framesBefore,
    `${MEMORY_EVENTS} events: heap ${(before / 1048576).toFixed(1)}MB -> ${(after / 1048576).toFixed(1)}MB ` +
    `(growth ${(growth / 1024).toFixed(0)}KB vs ${HEAP_GROWTH_BUDGET_BYTES / 1048576}MB budget), ` +
    `frames ${framesBefore}->${framesAfter}`);
}

/* -------------------------------------------------------------------------------------------- */
/* gestures: static + behavioural                                                              */

function gestureStaticCheck() {
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const css = readFileSync(join(ROOT, 'style.css'), 'utf8');
  const main = readFileSync(join(ROOT, 'src', 'main.js'), 'utf8');
  const checks = [
    ['viewport user-scalable=no', /user-scalable=no/.test(html)],
    ['viewport maximum-scale=1', /maximum-scale=1/.test(html)],
    ['css touch-action:none', /touch-action:\s*none/.test(css)],
    ['css overscroll-behavior:none', /overscroll-behavior:\s*none/.test(css)],
    ['css user-select:none', /user-select:\s*none/.test(css)],
    ['css touch-callout:none', /-webkit-touch-callout:\s*none/.test(css)],
    ['gesturestart prevented', /gesturestart[\s\S]{0,160}preventDefault/.test(main)],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  record('gestures-static', failed.length === 0,
    failed.length === 0 ? `${checks.length}/${checks.length} invariants present` : `missing: ${failed.join(', ')}`);
}

const GESTURE_VIEWS = [
  { width: 390, height: 844, label: '390x844 portrait (phone)' },
  { width: 844, height: 390, label: '844x390 landscape (phone)' },
  { width: 1024, height: 768, label: '1024x768 landscape (tablet)' },
  { width: 768, height: 1024, label: '768x1024 portrait (tablet)' },
];

async function gestureBehaviourCheck(server, browser) {
  for (const view of GESTURE_VIEWS) {
    const ctx = await browser.newContext({
      viewport: { width: view.width, height: view.height },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await ctx.newPage();
    const bag = { errors: [], warnings: [] };
    watchErrors(page, bag);
    try {
      await bootPage(page, `${server.url}/?seed=7`);
      await dismissSplash(page, { touch: true });

      /* Multi-touch mash over raw CDP: three fingers, start/move/end. touch-action:none +
       * overscroll-behavior:none must eat all of it — no scroll, no zoom, no selection.
       * (Pull-to-refresh is Chrome-Android-only and cannot be provoked here; the static
       * overscroll-behavior + fixed-body checks are its cover.) */
      const cdp = await ctx.newCDPSession(page);
      const pts = [
        { x: view.width * 0.3, y: view.height * 0.4, id: 1 },
        { x: view.width * 0.5, y: view.height * 0.6, id: 2 },
        { x: view.width * 0.7, y: view.height * 0.5, id: 3 },
      ];
      const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
      await send('touchStart', pts);
      for (let i = 0; i < 8; i++) {
        const moved = pts.map((p, j) => ({ ...p, x: p.x + Math.sin(i + j) * 24, y: p.y + Math.cos(i + j) * 24 }));
        await send('touchMove', moved);
        await sleep(40);
      }
      await send('touchEnd', pts);
      await sleep(400);

      const snap = await snapshot(page);
      const noScroll = snap.scrollX === 0 && snap.scrollY === 0 && snap.scrollTop === 0
        && snap.scrollHeight <= snap.innerHeight + 2;
      const noZoom = snap.vvScale === 1;
      const noSelection = snap.selection === '';
      const reacted = snap.particles > 0 || snap.liveParticles > 0 || snap.hype > 0;
      record(`gestures ${view.width}x${view.height}`,
        noScroll && noZoom && noSelection && reacted && bag.errors.length === 0,
        `scroll=(${snap.scrollX},${snap.scrollY}) scale=${snap.vvScale} ` +
        `selection=${snap.selection ? 'YES' : 'none'} reacted(particles=${snap.particles}, hype=${snap.hype.toFixed(2)}) ` +
        `errors=${bag.errors.length}${reacted ? '' : ' [touch never reached the app — assertions vacuous]'}`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('smoke crashed:', err);
  process.exitCode = 1;
});

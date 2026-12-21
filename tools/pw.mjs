/**
 * MASH — shared browser harness for the dev tools (smoke, screenshots). Ticket 8.
 *
 * Dev-only plumbing. bench-mash stays dependency-free by contract (scaffold tests: no
 * package.json, no node_modules, no binary assets anywhere in the tree) — so playwright is NOT
 * installed here. It is resolved, in order, from: a local install (if one ever exists),
 * $MASH_PLAYWRIGHT (a playwright package directory), or bench-keen's dev install — the prior-art
 * repo this machine already proved the cached-chromium + SwiftShader path with. The browsers
 * themselves come from ~/.cache/ms-playwright (chromium-1255 for playwright 1.64).
 * Nothing in src/ may import this file; the Dockerfile never sees it.
 *
 * What lives here:
 *   - launch():        headless chromium from the local cache (SwiftShader gives real webgl2),
 *   - startServer():   spawns tools/serve.mjs on a free port and waits for /healthz,
 *   - watchErrors():   collects console errors/warnings + pageerrors into a bag,
 *   - dismissSplash(): taps/clicks the splash away (centre-ish, never the top-left exit corner),
 *   - startMash():     fire-and-forget in-page input driver (keys + pointer taps),
 *   - snapshot():      one round-trip read of the whole __MASH__ read surface.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SERVE = join(HERE, 'serve.mjs');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolve the playwright package without installing it into the repo (see header).
 * @returns {Promise<{chromium: import('playwright').BrowserType>}>}
 */
async function importPlaywrightFrom(dirOrFile) {
  const target = dirOrFile.endsWith('.mjs')
    ? dirOrFile
    : join(dirOrFile, 'index.mjs');
  if (!existsSync(target)) throw new Error(`no playwright entry at ${target}`);
  const pw = await import(pathToFileURL(target).href);
  if (!pw || !pw.chromium) throw new Error(`${target} does not export chromium`);
  return pw;
}

export async function loadChromium() {
  /* 1. a local install, should one ever exist */
  try {
    const pw = await import('playwright');
    if (pw && pw.chromium) return pw;
  } catch { /* not installed here — that is the normal state */ }
  /* 2. explicit override */
  if (process.env.MASH_PLAYWRIGHT) {
    return importPlaywrightFrom(process.env.MASH_PLAYWRIGHT);
  }
  /* 3. bench-keen's dev install — prior art on this machine */
  const keen = join(homedir(), 'Projects', 'Home', 'bench-keen', 'node_modules', 'playwright');
  if (existsSync(join(keen, 'index.mjs'))) return importPlaywrightFrom(keen);
  throw new Error(
    'playwright not found. Install it somewhere (e.g. `npm i playwright` in a scratch dir, or in ' +
    '~/Projects/Home/bench-keen which already has it) and point MASH_PLAYWRIGHT at the package ' +
    'directory, or run `npm i playwright` inside bench-mash if the scaffold tests ever allow it.',
  );
}

/**
 * Resolve a chromium binary, in order of preference:
 *   1. $MASH_CHROME
 *   2. playwright's own registry resolution (when `npx playwright install` has run)
 *   3. the newest cached build under ~/.cache/ms-playwright/chromium-<n>/chrome-linux64/chrome
 * The cached-build fallback is what makes the tool work on this machine without re-downloading
 * ~150MB: playwright 1.64 pairs with chromium-1255, which is already in the cache.
 */
export function resolveExecutable(chromium) {
  if (process.env.MASH_CHROME) {
    if (!existsSync(process.env.MASH_CHROME)) throw new Error(`MASH_CHROME does not exist: ${process.env.MASH_CHROME}`);
    return process.env.MASH_CHROME;
  }
  try {
    const p = chromium.executablePath();
    if (p && existsSync(p)) return p;
  } catch { /* registry does not know about an install — fall through */ }

  const base = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(base)) {
    const candidates = readdirSync(base)
      .filter((d) => /^chromium-\d+$/.test(d))
      .map((d) => ({ dir: d, n: Number(d.split('-')[1]) }))
      .sort((a, b) => b.n - a.n)
      .map(({ dir }) => join(base, dir, 'chrome-linux64', 'chrome'))
      .filter((p) => existsSync(p));
    if (candidates.length > 0) return candidates[0];
  }
  throw new Error(
    'no chromium binary found. Either run `npx playwright install chromium` in this repo, ' +
    'or point MASH_CHROME at a chrome executable.',
  );
}

/**
 * Launch headless chromium. SwiftShader flags are belt-and-braces: plain headless already gives
 * webgl2 here (probe: ANGLE/Vulkan/SwiftShader), but the flags keep it working on nodes where the
 * unsafe-swiftshader fallback is off by default. `--enable-precise-memory-info` de-buckets
 * performance.memory so the 10k-event leak check has real resolution.
 */
export async function launch(extraArgs = []) {
  const { chromium } = await loadChromium();
  const executablePath = resolveExecutable(chromium);
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: [
      '--enable-unsafe-swiftshader',
      '--enable-precise-memory-info',
      ...extraArgs,
    ],
  });
  return { browser, executablePath };
}

/**
 * Start tools/serve.mjs (the same static server the container's nginx mirrors) on the first free
 * port in [portStart, portStart+16). Resolves with { url, port, close() }.
 */
export async function startServer(portStart = 8797) {
  for (let port = portStart; port < portStart + 16; port++) {
    const child = spawn(process.execPath, [SERVE, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`${url}/healthz`);
        if (res.ok) {
          return {
            url,
            port,
            close: () => { try { child.kill(); } catch { /* already gone */ } },
          };
        }
      } catch { /* not up yet */ }
      await sleep(120);
    }
    try { child.kill(); } catch { /* ignore */ }
    if (stderr.trim()) console.error(`serve.mjs on ${port}: ${stderr.trim()}`);
  }
  throw new Error(`no free dev-server port in ${portStart}..${portStart + 15}`);
}

/** Attach console/pageerror collectors to a page. `bag` = { errors: [], warnings: [] }. */
export function watchErrors(page, bag) {
  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error') bag.errors.push(msg.text());
    else if (type === 'warning') bag.warnings.push(msg.text());
  });
  page.on('pageerror', (err) => bag.errors.push(`pageerror: ${err && err.stack ? err.stack.split('\n')[0] : err}`));
}

/** Navigate and wait for the app's read surface. Fails loudly if the module never booted. */
export async function bootPage(page, url, timeout = 20000) {
  await page.goto(url, { waitUntil: 'load', timeout });
  await page.waitForFunction(() => !!window.__MASH__, null, { timeout });
}

/**
 * Dismiss the splash with a real gesture at a show-friendly spot (never the top-left exit
 * corner). `touch` contexts must use touchscreen.tap — mouse clicks do not fire touch listeners,
 * although the splash also listens for pointerdown so either works; keep them honest anyway.
 */
export async function dismissSplash(page, { touch = false, timeout = 10000 } = {}) {
  const vp = page.viewportSize() || { width: 1280, height: 800 };
  const x = Math.round(vp.width * 0.62);
  const y = Math.round(vp.height * 0.62);
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  await page.waitForFunction(() => {
    const el = document.getElementById('splash');
    return !el || el.dataset.dismissed === '1';
  }, null, { timeout });
}

/**
 * Fire-and-forget in-page input driver: `count` events at `intervalMs` apart. Every event is a
 * keydown; every `pointerEvery`-th event (0 = never) is wrapped in a pointer down/up pair at a
 * random spot that avoids the 96px top-left exit corner. Progress lands on window.__mashDrive
 * so the caller can poll it while sampling the show.
 */
export async function startMash(page, { count, intervalMs, pointerEvery = 3 }) {
  await page.evaluate(({ count, intervalMs, pointerEvery }) => {
    const s = { total: count, done: 0, finished: false };
    window.__mashDrive = s;
    const W = () => window.innerWidth;
    const H = () => window.innerHeight;
    let pid = 1;
    const showPoint = () => {
      /* Rejection-sample out of the exit corner (and out of the right/bottom 8% margins). */
      for (let tries = 0; tries < 8; tries++) {
        const x = 40 + Math.random() * (W() - 80);
        const y = 40 + Math.random() * (H() - 80);
        if (x > 130 || y > 130) return { x, y };
      }
      return { x: W() * 0.6, y: H() * 0.6 };
    };
    (async () => {
      for (let i = 0; i < count; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
        if (pointerEvery > 0 && i % pointerEvery === 0) {
          const { x, y } = showPoint();
          const base = { clientX: x, clientY: y, pointerId: pid, bubbles: true, pointerType: 'touch', isPrimary: true };
          window.dispatchEvent(new PointerEvent('pointerdown', base));
          await new Promise((r) => setTimeout(r, 35));
          window.dispatchEvent(new PointerEvent('pointerup', base));
          pid = (pid % 8) + 1;
        }
        s.done = i + 1;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      s.finished = true;
    })();
  }, { count, intervalMs, pointerEvery });
}

/** Wait for a startMash() driver to finish (polls window.__mashDrive.finished). */
export async function waitMashDone(page, timeoutMs = 120000) {
  await page.waitForFunction(() => window.__mashDrive && window.__mashDrive.finished, null, {
    timeout: timeoutMs,
    polling: 500,
  });
}

/** One round-trip read of the __MASH__ surface + the gesture-relevant viewport facts. */
export function snapshot(page) {
  return page.evaluate(() => {
    const M = window.__MASH__;
    const st = M.stats();
    return {
      frames: M.frames,
      running: M.running,
      particles: M.particles,
      emoji: M.emoji,
      liveParticles: M.liveParticles,
      hype: M.hype,
      quality: M.quality,
      dpr: M.dpr,
      combo: M.state.combo,
      seed: M.seed,
      emaMs: st.emaMs,
      dprTransitions: st.dprTransitions,
      panelOpen: M.panelOpen,
      hidden: document.hidden,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      scrollTop: document.scrollingElement ? document.scrollingElement.scrollTop : 0,
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      vvScale: window.visualViewport ? window.visualViewport.scale : 1,
      selection: window.getSelection ? String(window.getSelection()) : '',
    };
  });
}

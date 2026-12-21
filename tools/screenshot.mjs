/**
 * MASH — screenshot tool (ticket 8 evidence for the PR).
 *
 *   node tools/screenshot.mjs [outdir]     default outdir: /tmp/mash-shots
 *
 * Shots land OUTSIDE the repo tree on purpose: the scaffold tests scan the whole repo for binary
 * assets (DESIGN acceptance 5 — no images, ever) and do not consult .gitignore, so a png left in
 * the tree turns the unit suite red. Evidence is published to the ticket as artifacts before the
 * worktree goes away, so nothing needs to persist here.
 *
 * Boots the real page in headless chromium (SwiftShader webgl2), dismisses the splash, mashes
 * until an emoji storm is on screen (spectacle every 8th combo), then captures:
 *
 *   mash-splash.png            1280x800   the splash, before any gesture (first paint proof)
 *   mash-desktop.png           1280x800   the show mid-mash, desktop
 *   mash-tablet-landscape.png  1024x768   touch-emulated tablet
 *   mash-phone-portrait.png    390x844    touch-emulated phone
 *
 * Publish with: slop-bot artifact add --file screenshots/<name>.png --title "..."
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, startServer, watchErrors, bootPage, dismissSplash, startMash, snapshot, sleep } from './pw.mjs';

const OUT = process.argv[2] || '/tmp/mash-shots';

async function shoot({ server, browser, name, width, height, touch = false, preSplashShot = false }) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    hasTouch: touch,
    isMobile: touch,
    deviceScaleFactor: touch ? 2 : 1,
  });
  const page = await ctx.newPage();
  const bag = { errors: [], warnings: [] };
  watchErrors(page, bag);
  try {
    await bootPage(page, `${server.url}/?seed=1234`);
    await page.waitForFunction(() => window.__MASH__.frames > 3, null, { timeout: 10000 });
    if (preSplashShot) {
      await page.screenshot({ path: join(OUT, name) });
      console.log(`  ${name}  (splash, pre-gesture)`);
      return true; /* the splash shot IS the evidence here — do not mash over it */
    }
    await dismissSplash(page, { touch });
    /* A long-enough burst for a spectacle to land (every 8th combo, min gap 2.5s), then wait for
     * the emoji storm to actually be on screen so the evidence shows the full show, not just
     * particles. If no storm lands in time, shoot anyway — particles alone are still evidence. */
    await startMash(page, { count: 110, intervalMs: 50, pointerEvery: 2 });
    const gotEmoji = await page
      .waitForFunction(() => window.__MASH__.emoji > 0, null, { timeout: 14000 })
      .then(() => true)
      .catch(() => false);
    await sleep(gotEmoji ? 250 : 2500);
    const snap = await snapshot(page);
    await page.screenshot({ path: join(OUT, name) });
    console.log(`  ${name}  particles=${snap.particles} live=${snap.liveParticles} emoji=${snap.emoji}${gotEmoji ? '' : ' (no storm landed)'} hype=${snap.hype.toFixed(2)} quality=${snap.quality.toFixed(2)} errors=${bag.errors.length}`);
    if (bag.errors.length > 0) console.error(`    errors: ${bag.errors.join(' | ')}`);
    return bag.errors.length === 0;
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const server = await startServer(Number(process.env.MASH_SHOT_PORT) || 8817);
  const { browser, executablePath } = await launch();
  console.log(`MASH screenshots -> ${OUT}`);
  console.log(`  chromium: ${executablePath}`);
  let ok = true;
  try {
    ok = await shoot({ server, browser, name: 'mash-splash.png', width: 1280, height: 800, preSplashShot: true }) && ok;
    ok = await shoot({ server, browser, name: 'mash-desktop.png', width: 1280, height: 800 }) && ok;
    ok = await shoot({ server, browser, name: 'mash-tablet-landscape.png', width: 1024, height: 768, touch: true }) && ok;
    ok = await shoot({ server, browser, name: 'mash-phone-portrait.png', width: 390, height: 844, touch: true }) && ok;
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  console.log(ok ? 'done — zero console errors across all views' : 'done WITH console errors (see above)');
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  console.error('screenshot crashed:', err);
  process.exitCode = 1;
});

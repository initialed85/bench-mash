# MASH

Fullscreen, no-rules, very loud colour for small hands. A single-page sensory toy: touch the screen
and the world reacts — particles, flashes, emoji, noise. Mashing makes more happen.

**Live: https://mash.dev.initialed85.cc** (home-dev cluster, nginx static host, one pod, no auth).

> `bench-mash` is the repo and image prefix — this is also a benchmark for the slop-bot workflow.
> The product is just **MASH**.

## Run it

No build step, no dependencies to install:

```bash
./tools/dev.sh          # serves on http://127.0.0.1:8765
python3 -m http.server 8765   # or just this
```

## Test it

```bash
node --test tools/*.test.mjs  # all seven suites (scaffold, model, render, audio, emoji, ui, integration)
node tools/smoke.mjs          # headless smoke + perf: boot, 500 inputs, 60s fps soak, tab-hidden, 10k-event heap, gesture matrix
node tools/screenshot.mjs     # PR evidence shots -> /tmp/mash-shots (kept out of the repo tree: the asset scan forbids pngs)
```

Pass the test files, not the directory: `node --test tools/` does not expand directories on this
Node build (v22.23.4 — it tries to `require()` the directory and dies with MODULE_NOT_FOUND).

`smoke.mjs`/`screenshot.mjs` drive a real headless chromium (playwright + the cached
chromium-1255 build; SwiftShader gives real webgl2). playwright is not installed into this repo —
scaffold tests forbid package.json/node_modules — so it is resolved from `$MASH_PLAYWRIGHT` or
bench-keen's dev install (see `tools/pw.mjs`). The 60s fps soak and the 10k-event heap check are
part of `smoke.mjs` (`--quick` for a ~40s dev iteration).

## Play

| input | does |
|---|---|
| any key | burst + pitched blip |
| mouse move | sparkle trail when the show is hot; parallax camera lean |
| mouse click / drag | burst, sustained emitter, bigger ring on release |
| touch (multi-touch) | a burst per finger; drag = continuous emitter + ribbon |
| two-finger pinch | pinch-out = big ring, pinch-in = bloom collapse |
| gamepad | sticks, buttons and triggers all fire effects (per-button timbre); big events rumble |
| `M` `A` `S` `H` in order | **parent panel** — calm mode, sound, palette, emoji pack, intensity, seed, exit |
| hold Start/Options 1.2s | parent panel (gamepad) |
| touch-hold top-left corner 1.2s | parent panel (tablet — no keyboard needed) |
| `M` alone (no combo in flight) | mute toggle |
| `Esc` | leaves fullscreen (browser-native; the show keeps running, dimmed) |

Nothing to win, lose, read or install. The show never stops.

## Safety

Flashes are rate-governed to ≤3/second, `prefers-reduced-motion` starts the app in calm mode, and
calm mode is a real toggle in the parent panel. No cookies, no analytics, no third-party requests.

## Layout

```
index.html style.css        shell, full-bleed layout, gesture suppression
vendor/                     three.js (vendored, version + sha256 recorded)
src/effects/                the effect model — pure JS, no WebGL/DOM, this is what tests drive
src/render/                 three.js scene, instanced particles, glow sprites, adaptive quality
src/input/                  keyboard/mouse/touch/gamepad normalisation + exit combo
src/audio/                  WebAudio synth + lookahead sequencer
src/ui/                     splash, parent panel, corner exit, toasts
tools/                      dev server, tests, smoke, screenshot, vendor script
.woodpecker/                lint, tests, build+push, kustomize deploy into home-ops
```

Full design, effect vocabulary, performance budget and acceptance criteria: **[DESIGN.md](DESIGN.md)**.

## Ship it

CI (Woodpecker) lints, tests, builds and pushes `docker.io/initialed85/bench-mash-frontend:<git sha>`
(`:latest` is published too, but the deployment manifest only ever pins the sha tag), then commits
that sha tag into `initialed85/home-ops` under `clusters/dev/applications/mash/`; Argo CD
auto-syncs the result to home-dev. Rollback is one `git revert` of the kustomize commit.
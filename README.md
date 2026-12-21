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
node --test tools/*.test.mjs  # scaffold + shell invariants; later tickets add rng, palette, governor, exit combo, scheduler
node tools/smoke.mjs          # headless smoke + perf verification (ticket 8): boot, 500 inputs, 60s soak, tab-hidden, 10k-event heap, gesture matrix
node tools/screenshot.mjs     # PR evidence shots -> /tmp/mash-shots (kept out of the repo tree: the asset scan forbids pngs)
```

Pass the test files, not the directory: `node --test tools/` does not expand directories on this
Node build (v22.23.4 — it tries to `require()` the directory and dies with MODULE_NOT_FOUND).

`smoke.mjs`/`screenshot.mjs` drive a real headless chromium (playwright + the cached
chromium-1255 build; SwiftShader gives real webgl2). playwright is not installed into this repo —
scaffold tests forbid package.json/node_modules — so it is resolved from `$MASH_PLAYWRIGHT` or
bench-keen's dev install (see `tools/pw.mjs`). `soak.mjs` lands with the safety ticket.

## Play

| input | does |
|---|---|
| any key | burst + pitched blip |
| mouse click / drag | burst, sustained emitter |
| touch (multi-touch) | a burst per finger |
| gamepad | buttons, sticks and triggers all fire effects; big events rumble |
| `M` `A` `S` `H` | **parent panel** — calm mode, sound, palette, emoji pack, intensity, exit |
| hold Start/Options 1.2s | parent panel (gamepad) |
| touch-hold top-left corner | parent panel (tablet — no keyboard needed) |
| `Esc` | leaves fullscreen |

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
src/ui/                     splash, parent panel
tools/                      dev server, tests, smoke, soak, vendor script
.woodpecker/                lint, build+push, kustomize deploy into home-ops
```

Full design, effect vocabulary, performance budget and acceptance criteria: **[DESIGN.md](DESIGN.md)**.
Deployment manifests live in `initialed85/home-ops` under
`clusters/dev/applications/mash/`.
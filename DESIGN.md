# MASH — design

**MASH** is the product. `bench-mash` is only the repo and image prefix: this is also a benchmark
for the slop-bot workflow, so the repo name says what it is testing, not what the thing is.

A single-page, fullscreen, no-rules sensory toy for a toddler. There is nothing to win, lose, read
or understand. You touch it and the world reacts: colour, light, particles, emoji, noise. Every
input makes something happen, and mashing makes more happen. It is a slot machine for a 3-year-old,
minus the money.

Target: `https://mash.dev.initialed85.cc` (home-dev cluster, public, no auth).

## Who is holding it

A toddler, usually on a **tablet in landscape**, sometimes with a Bluetooth gamepad, sometimes on a
laptop with a keyboard and mouse, sometimes on a phone. Consequences that are baked into the design
rather than bolted on later:

- **Touch is the primary input, not a fallback.** Everything the adult needs must be reachable with
  a finger; a keyboard-only exit path is a bug on a tablet.
- **The browser will fight us.** Mobile Safari and Chrome Android will steal double-taps for zoom,
  swipes for back-navigation, long-press for callouts and pull-to-refresh for reload. All of that
  has to be suppressed, and suppressing it is a first-class acceptance check, not polish.
- **Hardware is weak and hot.** A 4-year-old will leave a tab open for 40 minutes. Thermal
  throttling, battery drain and a frame budget that degrades instead of dying are requirements.
- **The screen is the whole device.** No chrome, no scrollbars, no address bar fighting for space
  once we are fullscreen; safe-area insets respected for notches and home indicators.

## The experience

1. **Splash.** One tap. Browsers require a user gesture for both fullscreen and audio, so the
   splash is honest about what it does: "tap anywhere". Tap → `requestFullscreen()` (best effort,
   see Mobile), audio context resumed, show starts, splash gone. No menus, no cookie banner, no
   loading spinner. The bundle is small enough that there is nothing to wait for.
2. **Show.** A living 3D scene: a drifting colour field, a warp starfield, ambient particles, slow
   autonomous bursts so the screen is never static even when nobody is touching it (attract mode).
3. **Mash.** Every input fires effects at the input's location. Rapid inputs build a **hype
   meter**, which drives particle budget, glow, camera shake, palette saturation and music tempo.
   Stop and it decays; the show relaxes but never goes dead.
4. **Big events.** Every 8 combos (`TUNING.SPECTACLE_EVERY`, tuned in ticket #7, confirmed in the
   live build by #10), and never more often than once per 2.5s (`SPECTACLE_MIN_GAP_MS`, glue-level
   in `src/main.js` so mashing can't machine-gun the audio riser), a weighted-random spectacle:
   emoji storm, rainbow cascade, palette swap, screen-filling ring, audio riser + chord, warp
   surge. Random enough that the toddler never learns the pattern, familiar enough that they keep
   mashing to see "the big one".
5. **Exit.** Deliberately awkward, deliberately reachable — see Exit and the parent panel.

## Input map

| input | effect |
|---|---|
| any key | burst at the cursor / last touch point, pitched blip, combo up |
| mouse move | sparkle trail while held hype is high; parallax camera lean |
| mouse click / hold | burst on down, sustained emitter on hold, bigger ring on release |
| touch (multi) | one burst per touch point; two-finger pinch-out = big ring, pinch-in = bloom collapse |
| touch drag | continuous emitter, ribbon trail |
| gamepad stick | burst aimed along stick direction; held stick = emitter + warp lean |
| gamepad triggers | big burst, extra shake, rumble |
| gamepad any button | burst + its own timbre per button index (so a masher hears variety) |
| `M` `A` `S` `H` in order, ≤2s apart | parent panel (see below) |
| hold gamepad Start/Options 1.2s | parent panel |
| touch-hold top-left corner 1.2s | parent panel — **the tablet path** |
| `Esc` | leaves fullscreen (browser-native); show keeps running, dimmed, with the exit hint |
| `M` (alone, no combo) | mute toggle — only when the parent panel is closed and no combo is in flight |

Rules for the input layer:

- Every input path produces a visible effect **within one frame** of the event. Latency is the
  product. `pointerdown`/`keydown` handlers do not await anything; they enqueue into the effect
  model and the frame loop drains it.
- Inputs are recorded with a timestamp and a normalised position; the model is the single source of
  truth, so replay and tests are possible.
- No input may be swallowed by the browser: `preventDefault` on the events that matter, `touch-action: none`,
  `user-select: none`, and the gamepad polled every frame (`getGamepads()` edge-detected) rather than
  relying on `gamepadconnected` alone, which misses buttons on some Android builds.
- The toddler will mash *everything*. Input spam must be rate-limited in the **model** (a cooldown
  per effect type, a global spawn budget) while still feeling responsive — the screen reacts to
  every tap, but 30 taps in a second do not allocate 30 scenes.

## Effect vocabulary

Each is a small, independently testable module writing into shared particle pools.

| effect | notes |
|---|---|
| **Burst** | radial additive sprites, 40–200, hue from the live palette, random drag/gravity/curl |
| **Ring** | expanding torus or camera-facing ring, fades, optional chromatic double |
| **Flash** | fullscreen additive quad, 60–120ms, luminance-capped, **rate-governed** (see Safety) |
| **Emoji pop** | billboarded emoji sprite, random scale 0.3×–3×, random spin, random velocity, fades |
| **Colour wash** | background gradient hue drift; whole-scene tint lerps toward the burst hue |
| **Shake** | camera jitter scaled by hype; off in calm mode |
| **Warp** | starfield stretch proportional to hype; the "going fast" feeling |
| **Ribbon** | trail quads from drag input, fades over ~400ms |
| **Zoom pulse** | FOV punch on big combos |
| **Hype meter** | 0..1, rises per input weighted by combo, exponential decay (half-life 2.5s, `TUNING.HYPE_HALF_LIFE_MS`); drives everything above |

Emoji: **no image files**. Glyphs are drawn once at boot into a canvas 2D atlas (128px cells,
system emoji font) and uploaded as a texture. Each session picks a random **pack** from a curated
set — animals, vehicles, dinosaurs, food, space, faces, sea creatures — and big events sometimes
swap the pack mid-show. Guard against tofu: verify the glyph renders non-blank at boot and fall
back to a shape-only pack if the platform's emoji font is missing (common on bare Linux kiosks,
less common on iPad/Android).

Randomness, in detail:

- **Seeded RNG** (xoshiro128** or mulberry32). Seed from `Date.now()` by default, overridable with
  `?seed=1234` / `#1234` so a good show can be replayed and so tests are deterministic. The active
  seed is displayed in the parent panel.
- **Weighted effect chooser** with a recently-used penalty, so the same effect rarely fires twice in
  a row, weighted by hype.
- **Palettes**: curated set of 8–10 HSL-constrained harmonies, plus optional slow hue drift and a
  hard swap on big events. Every palette must be legible on a bright tablet screen — no muddy
  mid-greys, no low-contrast pairs.
- **Nothing is on a fixed schedule.** Determinism lives in the RNG, not in the timing.

## Audio

WebAudio only — zero samples, zero assets, everything synthesised at runtime.

- Created lazily on the first gesture (autoplay policy); the splash tap is that gesture.
- `DynamicsCompressor` on the master bus, default master gain modest (~0.25), hard ceiling. Ears
  matter more than fidelity.
- A lookahead scheduler (25ms timer, 100ms horizon — the classic "A Tale of Two Clocks" pattern)
  drives a random pentatonic arpeggio: tempo `90 + hype * 90` BPM, filter cutoff tied to hype.
- Percussion: kick (sine pitch-drop), hat (filtered noise), snare/clap on big events.
- Per-input blips pitched by combo, so mashing plays a melody rather than a honk.
- Mute toggle in the parent panel + `M`; persisted in `localStorage` (`mash.v1.*`).
- Haptics: `gamepad.vibrationActuator.playEffect('dual-rumble', …)` in a try/catch for big events.
  Ignore silently where unsupported (iOS Safari has no gamepad vibration).

## Exit and the parent panel

The exit is a **gentle gate, not a security boundary** — the audience is a toddler, not an attacker,
and a curious child triggering it is fine because nothing in the panel is destructive except
"reset", which just resets the show.

- **Parent panel**: Resume · Calm mode · Sound on/off + volume · Palette picker · Emoji pack picker
  · Intensity slider · Seed (display + "new show") · Leave fullscreen · Reset.
- Reachable by all three paths in the input map: typed `MASH`, gamepad hold, corner touch-hold.
  The touch path is the one that matters on a tablet, so its hit target is ≥96×96 CSS px in the
  top-left safe-area corner, with a subtle visual hint after the show has been running 60s.
- Opening the panel **damps the show** (hype decays fast, flashes off, volume ducks) so it is
  visibly a different mode and a child does not think it is more fun.
- Panel is real DOM, keyboard-navigable, focus-trapped, `aria-modal`, large touch targets
  (≥48px), closeable with `Esc` / the `B` button / a big visible close button. It is the only
  accessibility surface in the app; the canvas itself is `aria-hidden` with a text alternative.

## Safety and accessibility (non-negotiable, public internet site)

- **Photosensitive epilepsy.** A flash governor caps luminous full-screen events to **≤3 per
  second** sustained, never alternates high-contrast red/blue pairs above 3Hz, and caps peak
  luminance. Asserted by a unit test on the scheduler, not by vibes.
- **`prefers-reduced-motion: reduce`** at boot → start in **calm mode**: no shake, no hard flashes,
  reduced particle counts, slower drift, a visible one-tap "go wild" affordance. Calm mode is a
  real mode with a real toggle, not a media-query side effect.
- **Heat and battery**: if frame time stays >33ms for 5s, auto-downgrade quality; if it stays
  >50ms, auto-enter calm mode and say so in a toast.
- **Tab hidden** (`visibilitychange`/`blur`) → stop the render loop, suspend audio, pause the hype
  decay so a returning child is not punished. Resume on focus without a flash storm.
- No data collection, no cookies, no third-party requests, no analytics. Public by design like the
  other bench apps: there is nothing here worth stealing.

## Performance budget

| budget | value |
|---|---|
| frame rate | 60fps target, **≥45fps sustained** on a mid-range tablet, degrade don't die |
| particle draw calls | 1 instanced mesh (+1 for emoji instancing) |
| particle cap | start 4k, adaptive 1k–8k; hard ceiling 8k |
| emoji sprites | hard ceiling 600 active |
| audio voices | ≤16 concurrent |
| device pixel ratio | clamp `min(devicePixelRatio, 2)`; drop to 1.25 when frame time >22ms sustained |
| allocation in frame loop | zero — pooled structs, preallocated typed arrays, no closures per frame |
| bundle | three.js vendored (~700KB min, gzipped ~170KB) + our code; no other runtime deps |
| first paint | <1s on a warm phone; the splash is pure CSS |

Adaptive quality is a first-class module: it measures frame time (EMA), moves a single `quality`
scalar (0..1) and everything else reads that scalar for particle counts, glow, shake and emoji
budget. Never branch on device model — branch on measured performance.

## Architecture

```
index.html                 shell: splash, canvas, parent panel, hints; meta/viewport tags
style.css                  full-bleed layout, 100dvh, safe-area insets, no-scroll gestures
vendor/                    three.module.min.js + three.core.min.js (version + sha256 recorded
                           in vendor/README.md; 0.185.1 is the last release with minified ESM)
src/
  main.js                  boot, lifecycle, rAF loop, visibility/resize handling, wiring,
                           spectacle pacing + attract-mode scheduling (glue)
  state.js                 session state: seed, hype, combo, palette, pack, calm, quality + TUNING
  rng.js                   seeded xoshiro/mulberry, deterministic; fork() for independent streams
  palette.js               palettes + drift + swap
  effects/
    model.js               the effect model: input event -> spawn requests -> pooled particles
    burst.js ring.js flash.js emoji.js ribbon.js warp.js shake.js
    chooser.js             weighted random effect selection with recency penalty
    governor.js            flash-rate governor + global spawn budget
    emoji-packs.js         curated per-session emoji packs
  render/
    three-scene.js         renderer, camera, lights, scene graph, additive materials
    particles.js           instanced particle + emoji meshes fed from the model
    camera-fx.js           shake, warp lean, parallax, zoom pulse
    glow.js                runtime-generated radial gradient sprite textures (fake bloom)
    emoji-atlas.js         canvas 2D -> texture atlas, tofu detection
    quality.js             adaptive quality scalar from frame-time EMA + DPR latch
  input/
    router.js              normalises keyboard/mouse/touch/pinch/gamepad to
                           { type, x, y, t, strength } (no per-device modules; one router)
    exit-combo.js          M-A-S-H state machine, gamepad hold, corner touch-hold
  audio/
    synth.js scheduler.js  WebAudio voices + lookahead sequencer (25ms timer, 100ms horizon)
  ui/
    splash.js panel.js     DOM controls, focus trap, persistence
    corner.js toasts.js    corner exit affordance, toast surface
tools/
  dev.sh serve.mjs         serve locally (127.0.0.1:8765) + open
  vendor-three.sh          pin/fetch three.js, record sha256
  *.test.mjs               node --test suites: scaffold, model, render, audio, emoji, ui,
                           integration (pure modules + stubbed DOM; no browser needed)
  stub.mjs                 minimal DOM/WebAudio/AudioContext stubs (see bench-chroma-rush/tools)
  pw.mjs                   playwright resolution + launch helpers (dev-only, never imported by src)
  smoke.mjs                headless smoke + perf: boot, inputs, 60s soak, hidden tab, 10k heap,
                           gesture matrix at 390x844 + 1024x768 both orientations
  screenshot.mjs           PR evidence shots (written to /tmp, never the repo tree)
Dockerfile                 nginx-unprivileged, static, /healthz
nginx.conf                 no-store for our files, gzip, /healthz
.woodpecker/lint.yaml      wp-woodpecker-lint gate
.woodpecker/test.yaml      node --test on PRs and master
.woodpecker/build.yaml     build+push, then wp-kustomize-deploy into home-ops
```

Design rules:

- **The effect model is pure and renderer-agnostic.** No WebGL, no DOM, no audio in
  `src/effects/**` or `src/state.js`. It takes `{type,x,y,t}` events and emits particle/spawn
  structs; tests run in plain node. The renderer is a thin consumer. This is what keeps a
  WebGL-heavy app testable in CI.
- **No build step.** Plain ES modules served as-is, like `bench-chroma-rush`. No npm install, no
  bundler, no TypeScript compile. `tools/vendor-three.sh` is the only "build".
- **Zero binary assets.** Emoji from the system font at runtime, glow sprites from canvas
  gradients, audio synthesised. The repo is code + one vendored JS file.
- **Persistence** is `localStorage` under `mash.v1.*` (calm, muted, volume, preferred palette/pack).
  Never required; the app must work with storage blocked.

## Mobile and tablet (first-class, not adapted)

- **Layout**: `100dvh` (not `100vh` — iOS Safari's dynamic toolbars), `position: fixed` body,
  `env(safe-area-inset-*)` on the corner affordance and panel, orientation-agnostic (works in both
  landscape and portrait; landscape preferred by the splash hint, never required).
- **Gesture suppression**: `touch-action: none`, `overscroll-behavior: none`,
  `-webkit-user-select: none`, `-webkit-touch-callout: none`, `user-scalable=no` +
  `maximum-scale=1` in the viewport meta, and `gesturestart` prevented on iOS. Double-tap zoom off.
  Acceptance: a 10-finger mash must not scroll, zoom, select text, or trigger pull-to-refresh.
- **Fullscreen reality**: the Fullscreen API is unavailable on iPhone Safari. On iOS the app must
  *look* fullscreen via CSS full-bleed + `apple-mobile-web-app-capable` /
  `apple-mobile-web-app-status-bar-style=black-translucent` and an "add to home screen" hint. On
  Android/Chrome, `requestFullscreen` in the splash gesture. Never block the show on it failing.
- **Multi-touch**: pointer events with pointerId tracking, per-pointer emitter, no cap below 5
  simultaneous touches; ignore pointer events that arrive as synthetic mouse emulation.
- **Gamepads on tablets**: iPadOS and Android support BT gamepads; map standard mapping
  (`buttons[0..16]`, `axes[0..3]`), handle connect/disconnect mid-show (`gamepadconnected` /
  `gamepaddisconnected`) and re-attach without a reload.
- **Perf on mobile GPUs**: clamp DPR, prefer one instanced draw call, avoid post-processing chains;
  if WebGL2 is missing, fall back to WebGL1-compatible paths or show the graceful message below.
- **If WebGL is unavailable**: a static gradient splash with "this device can't run MASH" and a
  link to the parent-panel-less 2D fallback is *nice to have*, not a blocker. Do not spend a ticket
  on a second renderer unless the smoke test says we need it.

## Testing strategy

1. **`node --test` on pure modules** — landed as seven suites (`tools/{scaffold,model,render,audio,
   emoji,ui,integration}.test.mjs`, 132 tests, all green in CI via `.woodpecker/test.yaml`):
   seeded RNG reproducibility, palette constraints, chooser weighting + no-repeat, hype rise/decay
   curves, flash governor caps (the ≤3/s assertion lives in `tools/model.test.mjs`: "governor:
   enforces BOTH the count cap and the minimum gap" and friends), exit-combo state machine
   (in-order, timeout, out-of-order, interrupted), gamepad mapping, emoji-pack fallback, audio
   scheduler timing against a mock `AudioContext` (pattern borrowed from
   `bench-chroma-rush/tools/mockaudio.mjs`), plus the DOM/UI factories driven through `stub.mjs`
   and the end-to-end integration wiring. Fast, no browser.
2. **Headless smoke** (`tools/smoke.mjs` against `chromium.dev.initialed85.cc` `/eval` +
   `/screenshot`, or Playwright if that service can't do WebGL): page boots with zero console
   errors, canvas has a WebGL context, 500 synthetic inputs raise the active particle count and the
   hype meter, 60s of scripted mashing holds ≥45fps (or the adaptive scaler demonstrably steps
   down), tab-hidden stops the loop, no memory growth over 10k events. Attach screenshots to the PR.
3. **Manual tablet pass** before the epic is called done: real device or at least a 390×844 and a
   1024×768 touch-emulated viewport; verify gesture suppression, corner-hold exit, multi-touch,
   landscape and portrait.
4. **Soak**: 10k input events, 60s continuous, check heap and fps.

## CI and deployment

Exactly the `bench-chroma-rush` pattern, which is proven:

- **`.woodpecker/lint.yaml`** — `initialed85/wp-woodpecker-lint` gate.
- **`.woodpecker/test.yaml`** — `node --test tools/*.test.mjs` on PRs and master (the unit suites
  must be green before a build can run).
- **`.woodpecker/build.yaml`** — step 1 builds on `beefcake-ci-1`'s own dockerd
  (`DOCKER_HOST: tcp://docker-beefcake-ci-1:2375`) and pushes
  `docker.io/initialed85/bench-mash-frontend:{<git sha>,latest}` using the native `dockerhub`
  secret; step 2 is the `initialed85/wp-kustomize-deploy` plugin, which commits the sha tag into
  `clusters/dev/applications/mash/kustomization.yaml` in home-ops using the
  `home-ops-deploy-key` secret. Both Woodpecker repos need to be added and trusted first — that is a
  multi-step manual thing the agent can do, and it is in the deploy ticket's acceptance checks.
- **home-ops**: `clusters/dev/applications/mash/` (namespace, deployment, service, ingress,
  kustomization) + `clusters/dev/applications/mash.yaml` (Argo CD Application, auto-sync,
  selfHeal, `CreateNamespace=true`). Namespace/app named `mash`, image
  `docker.io/initialed85/bench-mash-frontend`, port 8080, `nginx-unprivileged`, `/healthz` probes,
  `runAsNonRoot`, tiny resource requests (10m/32Mi, limit 200m/128Mi), cert-manager `letsencrypt`
  issuer, traefik ingress class, public — no auth, same reasoning as `chroma-rush`: a browser toy
  with no backend and no secrets.
- **Tag by sha, never `latest`**, so rollback is one `git revert` of the kustomize commit.

## Acceptance criteria (the epic is done when all of these hold)

1. `https://mash.dev.initialed85.cc` serves the app, full-bleed, no scrollbars, TLS valid.
2. Splash tap → fullscreen where supported, audio unlocked, show running.
3. Keyboard, mouse, touch and gamepad inputs each produce a visible effect within one frame.
4. Continuous mashing escalates (hype, particles, tempo) and decays when idle; the screen is never
   static, even untouched.
5. Emoji appear at varying sizes and rotations from a random per-session pack, no image assets.
6. Parent panel reachable by typed `MASH`, gamepad hold, **and** corner touch-hold; mute, calm
   mode, palette, pack, intensity, seed and exit all work from it.
7. Calm mode measurably reduces flash rate and disables shake; `prefers-reduced-motion` starts calm.
8. Flash governor holds ≤3 luminous flashes/second sustained — asserted by a test.
9. ≥45fps sustained for 60s of scripted mashing in the smoke test, or a demonstrable adaptive
   downgrade; tab-hidden pauses; no memory growth over 10k events.
10. Mobile: gesture suppression verified (no zoom/scroll/select/refresh during a multi-touch mash),
    works at 390×844 and 1024×768 in both orientations, safe-area insets respected.
11. Zero runtime npm dependencies and zero binary assets; three.js vendored with a recorded version
    and sha256.
12. CI green: lint, build, push `bench-mash-frontend:<sha>`, kustomize commit, Argo sync, pod
    healthy, site 200.
13. README documents the input map, the exit combo and the dev loop; DESIGN.md matches what shipped.

## Decisions taken (so the lead doesn't re-litigate them)

| decision | choice | why |
|---|---|---|
| rendering | **three.js**, vendored, WebGL2, additive instanced particles + canvas-generated glow sprites | Ed asked for a nice 3D engine; vendoring keeps the no-build, zero-asset rule |
| build | **none** — plain ES modules, no bundler, no TS | matches `bench-chroma-rush`; fastest dev loop, simplest CI |
| assets | **none** — runtime canvas atlas for emoji, synth audio, gradient glow | repo stays code-only; no font/image licensing or CDN deps |
| audio | WebAudio synth, **on** by default after the gesture, modest ceiling | toddler engagement; compressor + default gain protect ears |
| exit | typed `MASH` + gamepad hold + **corner touch-hold** | three input paths so a tablet can always get out |
| state | no server, no accounts, `localStorage` only | it is a toy; a backend would be a liability |
| image name | `docker.io/initialed85/bench-mash-frontend` | Ed's `-[component]` convention |
| cluster/host | home-dev, `mash.dev.initialed85.cc`, namespace `mash` | matches the other bench apps |

## Open questions — all resolved (ticket #10, 2026-12-21)

- **Big-event combo count and hype half-life: 8 combos / 2.5s, tuned by feel in ticket #7 and
  confirmed against the live build in #10.** `TUNING.SPECTACLE_EVERY = 8`,
  `TUNING.HYPE_HALF_LIFE_MS = 2500`, plus a glue-level `SPECTACLE_MIN_GAP_MS = 2500` between
  spectacles in `src/main.js` so a masher can't machine-gun the audio riser. Written back into
  "The experience" above.
- **Attract-mode seedability: yes — it cost nothing.** Shipped in #7 as its own RNG fork,
  `showRng.fork('attract')` (`src/main.js` tickAttract): a `?seed=` replay reproduces the ambient
  bursts too, and attract inputs never pass through `state.onInput`, so ambient bursts can't pump
  the hype meter.
- **PWA manifest + service worker: no.** A manifest wants an icon and an icon is a binary asset —
  forbidden by the zero-assets rule that keeps the repo code-only. iOS already has the
  look-fullscreen path via `apple-mobile-web-app-*` meta tags, and offline play is meaningless for
  a live toy whose image is sha-tagged; a service worker would only add stale-cache risk. Revisit
  only if Ed asks for an offline kiosk build.
- **2D fallback renderer: no.** The smoke test (#8, re-run for #10) shows WebGL2 everywhere we
  test — SwiftShader headless and real GPUs in the field — and the no-WebGL path already keeps the
  page alive with a single `console.warn` (the smoke test asserts exactly that warn and that the
  frame counter stays 0). DESIGN always said: do not spend a ticket on a second renderer unless
  the smoke test says we need it. It doesn't.
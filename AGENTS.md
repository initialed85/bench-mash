# bench-mash

Repo for **MASH** — see `DESIGN.md` for the whole spec before writing code.

- Product name is **MASH**; `bench-mash` is only the repo/image prefix (this doubles as a slop-bot
  workflow benchmark). Host is `mash.dev.initialed85.cc`, home-dev cluster, namespace `mash`.
- **No build step.** Plain ES modules, no bundler, no TypeScript, no runtime npm deps, no binary
  assets. `tools/vendor-three.sh` is the only "build".
- `src/effects/**` and `src/state.js` stay **pure** (no WebGL, no DOM, no audio). Tests in
  `node --test tools/` drive that model; the renderer is a thin consumer. Keep it that way or CI
  loses the ability to test anything.
- `src/ui/**` are factory-built DOM modules (`createPanel`, `createSplash`, `createToasts`,
  `createCornerExit`): no top-level side effects, platform access only inside the factories, so
  `node --test tools/` drives them through `tools/stub.mjs`. The integrator wires them into
  `src/main.js`; the hooks/injection contract is noted on ticket 6 and in each module's header.
- Emoji textures, glow sprites and all audio are generated at runtime. Do not add image or sample
  files.
- Image is `docker.io/initialed85/bench-mash-frontend`, tagged by git sha (never `latest` in the
  manifests). Deploy manifests are committed by CI's `wp-kustomize-deploy` step into
  `home-ops/clusters/dev/applications/mash/`.
- Prior art worth copying rather than reinventing: `~/Projects/Home/bench-chroma-rush` (static game
  + Woodpecker pipeline + headless smoke/mock-audio tools) and `home-ops/SERVICES.md` (CI plugin
  images, Woodpecker gotchas).
- Flash effects are rate-governed (≤3/second) for photosensitivity. Don't loosen that governor to
  make something look better.
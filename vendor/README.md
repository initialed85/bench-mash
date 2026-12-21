# vendor/

Vendored third-party code. Nothing here is built, bundled or transformed — these are the upstream
files, copied verbatim, served as-is by nginx. Do not edit them by hand; re-run
`tools/vendor-three.sh` to update.

## three.js

| | |
|---|---|
| version | **0.185.1** |
| source | `https://registry.npmjs.org/three/-/three-0.185.1.tgz` |
| registry sha512 | `sha512-5aojFCXKwnjBRZvUnt3WFfEcvUJgkN5LlijRFN95hMy8WVkG4I0QNcJE+OuWvuJ0bOdStrbfXn0pkd6/QyiAlg==` (verified before extraction) |
| fetched | 2026-12-21T05:41:44Z |
| licence | MIT — see `LICENSE` |

| file | bytes | sha256 |
|---|---|---|
| `three.module.min.js` | 365552 | `86bcee248b64f44bcfc23c331ae74619061957d59cab040171dcb6fb5900beb6` |
| `three.core.min.js` | 385386 | `05b2609338c76cd65daf74f3ac515bc9a5045e1b3b33edc07d8c9bd55250fa90` |

Both files are required: `three.module.min.js` imports `./three.core.min.js`. Combined
gzipped size is 188043 bytes (~183KB), which is what a browser actually
downloads — see the bundle budget in `DESIGN.md`.

### Why this version and not the latest

three.js stopped publishing minified ESM builds in **r186**. From r186 onwards the npm tarball
carries only unminified `build/three.module.js` + `build/three.core.js` (2.1MB raw / 433KB
gzipped), and CDN `three.module.min.js` URLs for those versions are generated on the fly by
Terser while still importing the *unminified* core — so they are neither reproducible nor
suitable for SRI. **0.185.1** is the most recent release with official minified builds.

To move to a newer release, check that it ships one first:

```sh
curl -sL https://registry.npmjs.org/three/-/three-<version>.tgz | tar tzf - | grep 'build/.*min'
```

If it lists `build/three.module.min.js`, run `THREE_VERSION=<version> tools/vendor-three.sh`.

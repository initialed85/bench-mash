#!/usr/bin/env bash
# Vendor three.js into vendor/ as plain ES modules — this script is the repo's only "build".
#
# Why a pinned version and not "latest":
#   three.js stopped shipping minified ESM builds in r186. The npm tarballs for r186+ contain
#   only unminified build/three.module.js + build/three.core.js (2.1MB raw, 433KB gzipped), and
#   the CDNs that appear to offer `three.module.min.js` for those versions generate it on demand
#   with Terser and leave the `./three.core.js` import pointing at the *unminified* 1.5MB core —
#   dynamically generated, not SRI-able, not reproducible. r185.1 is the last release whose
#   tarball contains official minified builds, so that is what we pin. Bump deliberately when a
#   later release ships `build/three.module.min.js` again (check: tar tzf <tarball> | grep min).
#
# Provenance: the tarball is fetched over HTTPS from the npm registry and its sha512 is checked
# against the `dist.integrity` the registry publishes for that exact version before anything is
# extracted. The sha256 of every vendored file is then recorded in vendor/README.md.
set -euo pipefail

THREE_VERSION="${THREE_VERSION:-0.185.1}"
REGISTRY="https://registry.npmjs.org"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
VENDOR="$ROOT/vendor"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required (registry integrity check)" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> three.js@$THREE_VERSION"
META="$WORK/meta.json"
curl -fsSL --retry 3 "$REGISTRY/three/$THREE_VERSION" -o "$META"
TARBALL_URL="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["dist"]["tarball"])' "$META")"
EXPECTED_INTEGRITY="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["dist"]["integrity"])' "$META")"
[ -n "$TARBALL_URL" ] || { echo "registry returned no tarball URL" >&2; exit 1; }

TGZ="$WORK/three.tgz"
curl -fsSL --retry 3 "$TARBALL_URL" -o "$TGZ"

# Verify the download against the registry's published sha512 before extracting a byte of it.
ACTUAL_INTEGRITY="sha512-$(openssl dgst -sha512 -binary "$TGZ" | openssl base64 -A)"
if [ "$ACTUAL_INTEGRITY" != "$EXPECTED_INTEGRITY" ]; then
  echo "INTEGRITY MISMATCH for $TARBALL_URL" >&2
  echo "  expected $EXPECTED_INTEGRITY" >&2
  echo "  actual   $ACTUAL_INTEGRITY" >&2
  exit 1
fi
echo "    sha512 verified against registry dist.integrity"

tar xzf "$TGZ" -C "$WORK" \
  package/build/three.module.min.js \
  package/build/three.core.min.js \
  package/LICENSE

mkdir -p "$VENDOR"
cp "$WORK/package/build/three.module.min.js" "$VENDOR/three.module.min.js"
cp "$WORK/package/build/three.core.min.js"   "$VENDOR/three.core.min.js"
cp "$WORK/package/LICENSE"                   "$VENDOR/LICENSE"

# three.module.min.js imports './three.core.min.js', so both files must ship together.
grep -q 'three\.core\.min\.js' "$VENDOR/three.module.min.js" \
  || { echo "vendored module does not reference three.core.min.js — upstream layout changed" >&2; exit 1; }

MOD_SHA="$(sha256 "$VENDOR/three.module.min.js")"
CORE_SHA="$(sha256 "$VENDOR/three.core.min.js")"
MOD_BYTES="$(wc -c < "$VENDOR/three.module.min.js" | tr -d ' ')"
CORE_BYTES="$(wc -c < "$VENDOR/three.core.min.js" | tr -d ' ')"
GZIP_BYTES="$(cat "$VENDOR/three.module.min.js" "$VENDOR/three.core.min.js" | gzip -6 -c | wc -c | tr -d ' ')"

cat > "$VENDOR/README.md" <<EOF
# vendor/

Vendored third-party code. Nothing here is built, bundled or transformed — these are the upstream
files, copied verbatim, served as-is by nginx. Do not edit them by hand; re-run
\`tools/vendor-three.sh\` to update.

## three.js

| | |
|---|---|
| version | **$THREE_VERSION** |
| source | \`$TARBALL_URL\` |
| registry sha512 | \`$EXPECTED_INTEGRITY\` (verified before extraction) |
| fetched | $(date -u +%Y-%m-%dT%H:%M:%SZ) |
| licence | MIT — see \`LICENSE\` |

| file | bytes | sha256 |
|---|---|---|
| \`three.module.min.js\` | $MOD_BYTES | \`$MOD_SHA\` |
| \`three.core.min.js\` | $CORE_BYTES | \`$CORE_SHA\` |

Both files are required: \`three.module.min.js\` imports \`./three.core.min.js\`. Combined
gzipped size is $GZIP_BYTES bytes (~$((GZIP_BYTES / 1024))KB), which is what a browser actually
downloads — see the bundle budget in \`DESIGN.md\`.

### Why this version and not the latest

three.js stopped publishing minified ESM builds in **r186**. From r186 onwards the npm tarball
carries only unminified \`build/three.module.js\` + \`build/three.core.js\` (2.1MB raw / 433KB
gzipped), and CDN \`three.module.min.js\` URLs for those versions are generated on the fly by
Terser while still importing the *unminified* core — so they are neither reproducible nor
suitable for SRI. **$THREE_VERSION** is the most recent release with official minified builds.

To move to a newer release, check that it ships one first:

\`\`\`sh
curl -sL https://registry.npmjs.org/three/-/three-<version>.tgz | tar tzf - | grep 'build/.*min'
\`\`\`

If it lists \`build/three.module.min.js\`, run \`THREE_VERSION=<version> tools/vendor-three.sh\`.
EOF

echo "    wrote vendor/three.module.min.js ($MOD_BYTES bytes)"
echo "    wrote vendor/three.core.min.js   ($CORE_BYTES bytes)"
echo "    wrote vendor/LICENSE"
echo "    wrote vendor/README.md (sha256 recorded)"
echo "==> done"

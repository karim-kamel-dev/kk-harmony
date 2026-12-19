#!/usr/bin/env bash
# Copies the page, the engine and the fonts into the Android app's assets.
# assets/www is gitignored: the repo root is the one home of the page, GitHub Pages serves it,
# and this puts the same files inside the APK.
set -euo pipefail
cd "$(dirname "$0")/.."
DEST=android/app/src/main/assets/www
mkdir -p "$DEST/fonts"
cp index.html engine.js "$DEST/"
cp fonts/*.woff2 "$DEST/fonts/"
ls -la "$DEST" "$DEST/fonts"

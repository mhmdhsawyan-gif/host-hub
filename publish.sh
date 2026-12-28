#!/bin/sh
# Build, then publish to the GitHub clone given as $1. Installed apps pick it up by themselves.
set -e
REPO="$1"; V=$(node -p "require('./package.json').version")
npx electron-builder --win zip --x64 -c.win.signAndEditExecutable=false --publish never
rm -rf "$REPO/dist"; mkdir -p "$REPO/dist"
gzip -9nc release/win-unpacked/resources/app.asar > "$REPO/dist/app-$V.asar.gz"
SHA=$(sha256sum "$REPO/dist/app-$V.asar.gz" | cut -d' ' -f1)
printf '{"version":"%s","file":"dist/app-%s.asar.gz","sha256":"%s"}\n' "$V" "$V" "$SHA" > "$REPO/update.json"
cp -r boot.js updater.js vault.js main.js server.js engine.js dashboard.html package.json package-lock.json publish.sh ui build "$REPO/"
printf 'node_modules\nrelease\ndata\nworkspace\n' > "$REPO/.gitignore"

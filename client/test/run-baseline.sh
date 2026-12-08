#!/usr/bin/env bash
# WS1 client baseline: vendor pin check + existing Karma/Jasmine unit suite (single run).
# Needs the client devDependencies installed (npm install) on the Node used for the
# AngularJS 1.2 toolchain (baseline recorded on Node 0.10.48) and a Chrome/Chromium binary.
#   CHROME_BIN=/path/to/chrome client/test/run-baseline.sh
set -euo pipefail
cd "$(dirname "$0")/.."

node test/verify-vendor.js

# karma 0.8 launches $CHROME_BIN with its own flags; wrap it so it runs headless in CI/containers.
CHROME="${CHROME_BIN:-$(command -v google-chrome || command -v chromium || command -v chromium-browser)}"
WRAPPER="$(mktemp -t karma-chrome-XXXXXX)"
trap 'rm -f "$WRAPPER"' EXIT
printf '#!/bin/sh\nexec "%s" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage "$@"\n' "$CHROME" > "$WRAPPER"
chmod +x "$WRAPPER"

# Templates are compiled into dist/templates by html2js; the specs load them from there.
node -e "require('grunt').tasks(['html2js'], {}, function() {})"
CHROME_BIN="$WRAPPER" node node_modules/karma/bin/karma start test/config/unit.js --single-run --browsers Chrome

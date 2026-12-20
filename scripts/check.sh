#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/generate.sh --check
node_modules/.bin/prettier --check src/*.ts examples/*.mjs
npm test
node_modules/.bin/tsc --ignoreConfig --noEmit --module nodenext --target es2022 --types node --strict --allowJs --checkJs test/consumer.ts examples/prepare.mjs
npm pack --dry-run --ignore-scripts

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/generate.sh --check
node_modules/.bin/prettier --check src/*.ts examples/prepare.mjs examples/synthetic.json
npm test
npm pack --dry-run --ignore-scripts

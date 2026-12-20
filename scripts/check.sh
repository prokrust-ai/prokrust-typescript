#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/generate.sh --check
node_modules/.bin/prettier --check src/index.ts src/v1alpha1.ts
npm test
npm pack --dry-run --ignore-scripts

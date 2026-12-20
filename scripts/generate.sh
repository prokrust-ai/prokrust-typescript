#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in --check|"") ;; *) echo "Usage: $0 [--check]" >&2; exit 2 ;; esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
revision=$(jq -r .control.revision sdk.lock.json)
curl --retry 3 -fsSL "https://codeload.github.com/prokrust-ai/control-proto/tar.gz/$revision" -o "$tmp/source.tgz"
tar -xzf "$tmp/source.tgz" -C "$tmp"
root="$tmp/control-proto-$revision"
test "$(cat "$root/buf.commit")" = "$(jq -r .control.commit sdk.lock.json)"
node_modules/.bin/buf generate "$root/proto" --output "$tmp"
python3 -B scripts/generate_models.py "$tmp/models"
if [[ ${1:-} == --check ]]; then
    diff -ru src/models "$tmp/models"
    diff -ru src/gen "$tmp/gen"
else
    mkdir -p src/gen src/models
    cp -R "$tmp/models/." src/models/
    cp -R "$tmp/gen/." src/gen/
fi

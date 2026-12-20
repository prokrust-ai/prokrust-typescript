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
if [[ ${1:-} == --check ]]; then
    diff -ru src/gen "$tmp/gen"
else
    mkdir -p src/gen
    cp -R "$tmp/gen/." src/gen/
fi

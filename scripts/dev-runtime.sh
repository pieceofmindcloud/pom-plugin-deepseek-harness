#!/usr/bin/env bash
# Rebuild step of the POM's local development rebuild (`development.rebuild`
# in ui/manifest.json): the runtime archive build.rs embeds, written to
# $POM_PLUGIN_OUT_DIR. Reuse a staged Node.js runtime or fetch and cache it
# in the writable prepare directory. Always package the current launcher.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
out="${POM_PLUGIN_OUT_DIR:?dev-runtime: POM_PLUGIN_OUT_DIR is not set}"
platform="${POM_PLUGIN_PLATFORM:?dev-runtime: POM_PLUGIN_PLATFORM is not set}"
mkdir -p "$out"
work=$(mktemp -d "$out/runtime-prepare.XXXXXX")
trap 'rm -rf "$work"' EXIT

ready_stage() {
  local node=node
  if [[ "$platform" == windows-x86_64 ]]; then node=node.exe; fi
  [[ -s "$1/bin/$node" && -f "$1/npm/bin/npm-cli.js" && -s "$1/runtime.json" ]]
}

stage="$root/build/runtime-$platform"
if ! ready_stage "$stage"; then
  cache="$out/runtime-cache"
  stage="$cache/runtime-$platform"
  if ! ready_stage "$stage"; then
    echo "dev-runtime: fetching the runtime for $platform" >&2
    bash "$root/scripts/fetch-runtime.sh" --platform "$platform" --output "$work/bootstrap"
    ready_stage "$work/bootstrap/runtime-$platform"
    mkdir -p "$cache"
    mv "$work/bootstrap/runtime-$platform" "$cache" || ready_stage "$stage"
  fi
fi

scripts=(launcher.mjs dsh-install.mjs tools-api.mjs)
excludes=()
for name in "${scripts[@]}"; do excludes+=("--exclude=./$name"); done
archive="$out/runtime-$platform.tar.gz"
# Append the new scripts separately so tar's excludes only affect the stage.
COPYFILE_DISABLE=1 tar -cf "$work/runtime.tar" "${excludes[@]}" -C "$stage" .
COPYFILE_DISABLE=1 tar -rf "$work/runtime.tar" -C "$root/runtime" "${scripts[@]}"
gzip -c "$work/runtime.tar" > "$work/runtime.tar.gz"
mv "$work/runtime.tar.gz" "$archive"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$archive" | cut -d' ' -f1 > "$archive.sha256"
else
  shasum -a 256 "$archive" | cut -d' ' -f1 > "$archive.sha256"
fi
echo "dev-runtime: $archive" >&2

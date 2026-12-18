#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
: "${OUT:?}" "${TARGET:?}" "${LIB:?}" "${ELECTRON:?}" "${FIXTURE:?}" "${VALIDATOR:?}"
mkdir -p "$OUT"
private=$(mktemp -d)
trap 'rm -rf "$private"' EXIT
cp "$TARGET/share.node" "$TARGET/libmac_surface.dylib" "$private/"
for lib in "$LIB"/*.dylib; do ln -s "$lib" "$private/"; done
linked=$(otool -L "$private/share.node" | awk '/libmac_surface.dylib/ {print $1}')
install_name_tool -change "$linked" @loader_path/libmac_surface.dylib "$private/share.node"
codesign -f -s - "$private/share.node"
export ADDON="$private/share.node"
run(){
  local out="$OUT/$1-$2"
  local trace=''
  if [ "$1" = trace ]; then trace="$out.trace.json"; fi
  echo "$1 $2"
  TRACE="$trace" MODE="$1" ROUTE="$2" "$ELECTRON" --user-data-dir="$private/$1-$2" "$here/shared.cjs" > "$out.jsonl"
  if [ "$1" = check ]; then node "$VALIDATOR" "$FIXTURE" "$out.jsonl" > "$out.json"; fi
}
for route in external copy bitmap; do run check "$route"; done
for route in external copy bitmap; do run trace "$route"; done
node "$here/trace.cjs" "$OUT"
for route in external copy bitmap; do run r1 "$route"; done
for route in copy bitmap external; do run r2 "$route"; done
for route in bitmap external copy; do run r3 "$route"; done

#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
d=${DESKTOP:-../../apps/desktop}
out=${OUT:-$PWD/.build}
target="${CARGO_TARGET_DIR:-target}/release"
node_include=${NODE_INCLUDE:-$(dirname "$(command -v node)")/../include/node}
cargo build --offline --release --locked
xcrun clang++ -std=c++17 -O2 -bundle -undefined dynamic_lookup -I"$node_include" addon.cc \
  -framework CoreFoundation -L"$target" -lmac_surface -o "$target/share.node"
private=$(mktemp -d)
cp "$target/share.node" "$target/libmac_surface.dylib" "$private/"
for lib in "$d/resources/ffmpeg-lgpl/mac/lib/"*.dylib; do ln -s "$(cd "$(dirname "$lib")" && pwd -P)/$(basename "$lib")" "$private/"; done
linked=$(otool -L "$private/share.node" | awk '/libmac_surface.dylib/ { print $1 }')
install_name_tool -change "$linked" @loader_path/libmac_surface.dylib "$private/share.node"
codesign -f -s - "$private/share.node"
export ADDON="$private/share.node"
export FIXTURE="$out/709-1920x1080.mp4"
profile=$(mktemp -d)
"$d/../../node_modules/.bin/electron" --user-data-dir="$profile" "$PWD/show.cjs"

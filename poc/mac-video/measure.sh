#!/bin/bash
set -eu
cd "$(dirname "$0")"
d=${DESKTOP:-../../apps/desktop}
out=${OUT:-$PWD/.build}
bin="${CARGO_TARGET_DIR:-target}/release/mac-surface"
export DYLD_LIBRARY_PATH="$(cd "$d/resources/ffmpeg-lgpl/mac/lib" && pwd -P)"
"$bin" "$d/e2e/fixtures/media/test_1080p_color_709ltd.mp4" surface 4 1
for size in 1920x1080 3840x2160; do
  file="$out/709-$size.mp4"
  for mode in surface upload cpu; do "$bin" "$file" "$mode" 12 1; done
  for order in 'surface upload cpu' 'upload cpu surface' 'cpu surface upload'; do
    for mode in $order; do "$bin" "$file" "$mode" 90 0; done
  done
done

#!/bin/bash
set -eu
cd "$(dirname "$0")"
d=${DESKTOP:-../../apps/desktop}
out=${OUT:-$PWD/.build}
m="$d/e2e/fixtures/media"
b="$d/e2e/fixtures/decode-bench/order-hevc-648.mp4"
for ((i=1;i<=3;i++)); do
  for mode in sync async temporal; do
    "$out/vt" "$b" "$mode" 300 -1 1
    "$out/vt" "$m/test_1080p_30fps_6s.mp4" "$mode" 180 -1 0
    "$out/vt" "$m/test_1080p_color_2020_hevc10.mp4" "$mode" 30 -1 0
    "$out/vt" "$m/test_1080p_30fps_prores.mov" "$mode" 120 -1 0
    "$out/vt" "$m/test_2160p_gradient10_h264.mp4" "$mode" 30 -1 0
  done
  for n in 1 48 119 179 241 299; do
    "$out/vt" "$b" async 100 "$n" 1
  done
done
"$out/vt" "$b" raw-seek 100 179 1 || test $? = 1

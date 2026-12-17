#!/bin/bash
set -eu
cd "$(dirname "$0")"
d=${DESKTOP:-../../apps/desktop}
out=${OUT:-$PWD/.build}
mkdir -p "$out"
for res in 1920x1080 3840x2160; do
  "$d/resources/ffmpeg/mac/ffmpeg" -hide_banner -loglevel error -nostdin -n \
    -f lavfi -i "testsrc2=size=$res:rate=30:duration=4" -c:v libx264 -preset veryfast \
    -g 48 -bf 3 -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 \
    -color_trc bt709 -color_range tv "$out/$res.mp4"
  "$d/resources/ffmpeg/mac/ffmpeg" -hide_banner -loglevel error -nostdin -n \
    -i "$out/$res.mp4" -c:v copy \
    -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 \
    -color_trc bt709 -color_primaries bt709 -movflags +write_colr "$out/709-$res.mp4"
done

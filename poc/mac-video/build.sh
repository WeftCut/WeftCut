#!/bin/bash
set -eu
cd "$(dirname "$0")"
d=${DESKTOP:-../../apps/desktop}
lib=$(cd "$d/resources/ffmpeg-lgpl/mac" && pwd -P)
out=${OUT:-$PWD/.build}
mkdir -p "$out"
xcrun clang++ -std=c++20 -fobjc-arc -O2 -Wall -Wextra -I"$lib/include" -L"$lib/lib" \
  -framework Foundation -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework IOSurface \
  -lavformat -lavcodec -lavutil -Wl,-headerpad_max_install_names vt.mm -o "$out/vt"
for dylib in "$lib/lib"/lib{avformat,avcodec,avutil}.*.dylib; do
  name=$(basename "$dylib")
  if otool -L "$out/vt" |grep -Fq "@loader_path/$name "; then
    install_name_tool -change "@loader_path/$name" "$dylib" "$out/vt"
  fi
done
codesign -f -s - "$out/vt"

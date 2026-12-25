#!/usr/bin/env bash
# Rebuilds speedcore.js. Needs git, make, python3 and about 1.5 GB in WORK.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-/tmp/speedcore}
mkdir -p "$WORK" && cd "$WORK"
[ -d emsdk ] || git clone --depth 1 https://github.com/emscripten-core/emsdk
[ -d emsdk/upstream ] || (cd emsdk && ./emsdk install 3.1.64 && ./emsdk activate 3.1.64)
source emsdk/emsdk_env.sh 2>/dev/null
[ -d ffmpeg ] || (git clone --depth 1 --branch n7.1.1 https://github.com/FFmpeg/FFmpeg ffmpeg && git -C ffmpeg apply "$here/ffmpeg.patch")
mkdir -p ffmpeg-build && cd ffmpeg-build
[ -f config.h ] || "$WORK/ffmpeg/configure" --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm --target-os=none --arch=x86_32 \
  --enable-cross-compile --disable-asm --disable-x86asm --disable-inline-asm --disable-stripping --disable-programs --disable-doc \
  --disable-debug --disable-everything --disable-pthreads --disable-network --disable-autodetect --disable-avformat --disable-avdevice \
  --disable-swscale --disable-swresample --disable-avfilter --disable-runtime-cpudetect --enable-decoder=ac3,eac3 \
  --enable-encoder=ac3,eac3 --extra-cflags="-O3 -ffast-math"
make -j4 libavcodec/libavcodec.a libavutil/libavutil.a
# No SIMD and no threads: Tizen 6.5 runs Chromium 85.
emcc -O3 -ffast-math -I"$WORK/ffmpeg" -I. "$here/speedcore.c" libavcodec/libavcodec.a libavutil/libavutil.a \
  -o "$here/speedcore.js" -sMODULARIZE=1 -sEXPORT_NAME=make_speedcore -sSINGLE_FILE=1 -sENVIRONMENT=worker,node \
  -sINITIAL_MEMORY=25165824 -sALLOW_MEMORY_GROWTH=0 -sFILESYSTEM=0 -sMALLOC=emmalloc -sMIN_CHROME_VERSION=76 -Wno-undefined \
  -sEXPORTED_FUNCTIONS=_sc_open,_sc_write,_sc_read,_sc_packet,_sc_silence,_sc_close,_sc_rate,_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8
ls -l "$here/speedcore.js"

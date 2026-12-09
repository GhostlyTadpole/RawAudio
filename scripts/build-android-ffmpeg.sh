#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
ndk=${NDK_HOME:-${ANDROID_NDK_HOME:-}}
version=8.0.1
if [[ -z "$ndk" ]]; then
  printf '%s\n' '请设置 NDK_HOME。' >&2
  exit 1
fi
case $(uname -s) in
  Linux) host=linux-x86_64 ;;
  Darwin) host=darwin-x86_64 ;;
  *) printf '%s\n' '请在 Linux、WSL 或 macOS 构建 Android FFmpeg。' >&2; exit 1 ;;
esac

toolchain="$ndk/toolchains/llvm/prebuilt/$host/bin"
cc="$toolchain/aarch64-linux-android29-clang"
if [[ ! -x "$cc" ]]; then
  printf '%s\n' "找不到 Android arm64 编译器：$cc" >&2
  exit 1
fi

out=${RAWAUDIO_ANDROID_FFMPEG_DIR:-"$root/artifacts/android-ffmpeg"}
work="$root/artifacts/ffmpeg-build"
mkdir -p "$out" "$work"
out=$(cd "$out" && pwd)
archive="$work/ffmpeg-$version.tar.xz"
if [[ ! -s "$archive" ]]; then
  curl --fail --location --retry 2 "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz" -o "$archive.tmp"
  mv "$archive.tmp" "$archive"
fi
tar -xJf "$archive" -C "$work"
cd "$work/ffmpeg-$version"
./configure --target-os=android --arch=aarch64 --enable-cross-compile \
  --cc="$cc" --ld="$cc" --ar="$toolchain/llvm-ar" \
  --nm="$toolchain/llvm-nm" --ranlib="$toolchain/llvm-ranlib" --strip="$toolchain/llvm-strip" \
  --disable-autodetect --disable-network --disable-debug --disable-doc --disable-ffplay \
  --enable-jni --enable-mediacodec --enable-pic --enable-static --disable-shared \
  --extra-ldflags="-pie -Wl,-z,max-page-size=16384" \
  --extra-cflags="-fPIE"
make -j "${RAWAUDIO_BUILD_JOBS:-4}" ffmpeg ffprobe
install -m 755 ffmpeg "$out/librawaudio_ffmpeg.so"
install -m 755 ffprobe "$out/librawaudio_ffprobe.so"
cp COPYING.LGPLv2.1 "$out/COPYING.LGPLv2.1"
printf '%s\n' "FFmpeg $version: https://ffmpeg.org/releases/ffmpeg-$version.tar.xz" > "$out/source.txt"
printf '%s\n' "Android 媒体组件已生成：$out"

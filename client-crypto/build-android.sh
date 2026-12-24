#!/bin/sh
# Builds the Rust code for the Android app. Gradle runs this.
#   build-android.sh OUT           OUT/<abi>/libclient_crypto.so for every kind of phone we support
#   build-android.sh --host OUT    OUT/libclient_crypto.so for the tests on this computer
set -eu
cd "$(dirname "$0")"
NDK_VERSION=28.2.13676358
API=26
host=
[ "${1:-}" != --host ] || { host=yes; shift; }
out=${1:?where should the files go?}
work="$PWD/target/android"
# Without this the files would name folders of whoever built them.
flags="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src"

if [ "$host" ]; then
  RUSTFLAGS="$flags" cargo build --quiet --locked --release --target-dir "$work"
  mkdir -p "$out"
  cp "$work/release/libclient_crypto.so" "$out/"
  exit 0
fi

sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
bin="$sdk/ndk/$NDK_VERSION/toolchains/llvm/prebuilt/linux-x86_64/bin"
[ -d "$bin" ] || { echo "Android's NDK $NDK_VERSION isn't in $sdk." >&2; exit 1; }
build() { # abi, Rust's name, clang's name
  # Newer phones load memory in pages of 16 KB.
  env "CARGO_TARGET_$(echo "$2" | tr a-z- A-Z_)_LINKER=$bin/$3$API-clang" \
    RUSTFLAGS="$flags -C link-arg=-Wl,-z,max-page-size=16384" \
    cargo build --quiet --locked --release --target "$2" --target-dir "$work"
  mkdir -p "$out/$1"
  cp "$work/$2/release/libclient_crypto.so" "$out/$1/"
}
build arm64-v8a aarch64-linux-android aarch64-linux-android
build armeabi-v7a armv7-linux-androideabi armv7a-linux-androideabi
build x86_64 x86_64-linux-android x86_64-linux-android

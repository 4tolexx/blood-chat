#!/bin/sh
# Builds web/argon2id.wasm, web/mls.wasm and web/mls.js. Running the server doesn't need this, because the
# built files are in the repository. `--check` builds them again and compares. It is skipped without the same
# Rust version, because another one makes slightly different files.
set -eu
cd "$(dirname "$0")"
MADE_WITH="rustc 1.100.1"
BINDGEN="wasm-bindgen 0.2.130"
TARGET=wasm32-unknown-unknown
check=
[ "${1:-}" != --check ] || check=yes
have=$(rustc --version 2>/dev/null || echo "no Rust")
case "$have" in
  "$MADE_WITH "*) ;;
  *) echo "The files were made with $MADE_WITH, and this is $have." >&2
     [ -z "$check" ] || { echo "skipped: comparing web/argon2id.wasm and web/mls.wasm with their source"; exit 0; } ;;
esac
out=$(mktemp -d)
trap 'rm -r "${out:?}"' EXIT
# Without this the files would name folders of whoever built them, and differ from one computer to the next.
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src"
settle() {
  if [ "$check" ]; then
    cmp "$1" "../web/$2"
    echo "ok    web/$2 is what its source builds"
  else
    cp "$1" "../web/$2"
    chmod 644 "../web/$2"
  fi
}
mls=yes
if [ "$(wasm-bindgen --version 2>/dev/null)" != "$BINDGEN" ]; then
  echo "web/mls.wasm needs $BINDGEN: cargo install wasm-bindgen-cli --version ${BINDGEN#* } --locked" >&2
  [ "$check" ] || exit 1
  mls=
fi
# What was compiled stays in `target`, because building all of OpenMLS again takes most of a minute.
cargo build --quiet --locked --release --target "$TARGET" --target-dir target/page & argon2id=$!
if [ "$mls" ]; then cargo build --quiet --locked --release --target "$TARGET" --target-dir mls/target/page --manifest-path mls/Cargo.toml; fi
wait "$argon2id"
settle "target/page/$TARGET/release/client_crypto.wasm" argon2id.wasm
if [ -z "$mls" ]; then echo "skipped: comparing web/mls.wasm with its source"; exit 0; fi
wasm-bindgen --target web --no-typescript --omit-default-module-path --remove-name-section --remove-producers-section \
  --out-name mls --out-dir "$out" "mls/target/page/$TARGET/release/mls.wasm"
settle "$out/mls_bg.wasm" mls.wasm
settle "$out/mls.js" mls.js

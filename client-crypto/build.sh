#!/bin/sh
# Builds web/argon2id.wasm. Running the server doesn't need this, because the built file is in the
# repository. `--check` builds it again and compares. It is skipped without the same Rust version,
# because another one makes a slightly different file.
set -eu
cd "$(dirname "$0")"
MADE_WITH="rustc 1.100.1"
TARGET=wasm32-unknown-unknown
check=
[ "${1:-}" != --check ] || check=yes
have=$(rustc --version 2>/dev/null || echo "no Rust")
case "$have" in
  "$MADE_WITH "*) ;;
  *) echo "web/argon2id.wasm was made with $MADE_WITH, and this is $have." >&2
     [ -z "$check" ] || { echo "skipped: comparing web/argon2id.wasm with its source"; exit 0; } ;;
esac
out=$(mktemp -d)
trap 'rm -r "${out:?}"' EXIT
# Without this the file would name folders of whoever built it, and differ from one computer to the next.
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src"
cargo build --quiet --locked --release --target "$TARGET" --target-dir "$out"
built="$out/$TARGET/release/client_crypto.wasm"
if [ "$check" ]; then
  cmp "$built" ../web/argon2id.wasm
  echo "ok    web/argon2id.wasm is what its source builds"
else
  cp "$built" ../web/argon2id.wasm
  chmod 644 ../web/argon2id.wasm
fi

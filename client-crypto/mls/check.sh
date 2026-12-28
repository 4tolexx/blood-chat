#!/bin/sh
# The tests of encrypted groups: people, attacks and a random world, then the official test vectors in a
# WebAssembly build like the page's, and known security problems in the libraries. Skipped without Rust.
set -eu
cd "$(dirname "$0")"
command -v cargo >/dev/null || { echo "skipped: the tests of encrypted groups need Rust"; exit 0; }
cargo test --quiet --locked --lib
if [ "$(wasm-bindgen --version 2>/dev/null)" = "wasm-bindgen 0.2.130" ]; then node vectors.mjs; else echo "skipped: the test vectors need wasm-bindgen 0.2.130"; fi
if command -v cargo-audit >/dev/null; then
  for lock in Cargo.lock ../Cargo.lock; do
    # Without a network the list from last time has to do.
    cargo audit --quiet --file "$lock" || cargo audit --quiet --no-fetch --stale --file "$lock"
  done
  echo "ok    no known security problem in the libraries"
else echo "skipped: cargo audit isn't installed"; fi

#!/bin/sh
# CI only: run inside node:*-alpine with the checkout mounted at /w. Not shipped (outside package.json "files").
#   build: install the pinned Rust toolchain, run the cargo gates, build target/native/mc-native.node.
#   test:  install npm dependencies and run the native parity tests.
set -eu
owner="$(stat -c %u:%g /w)"
trap 'chown -R "$owner" /w' EXIT

case "$1" in
build)
  # rustup comes from Alpine's package index; it then installs the toolchain pinned in rust-toolchain.toml.
  apk add --no-cache build-base rustup >/dev/null
  export RUSTUP_HOME="$RUST_HOME/rustup" CARGO_HOME="$RUST_HOME/cargo"
  export PATH="$CARGO_HOME/bin:$PATH"
  # A musl cdylib must link dynamically; the musl default is a static C runtime.
  export RUSTFLAGS="-C target-feature=-crt-static"
  rustup-init -y --no-modify-path --default-toolchain none --profile minimal
  rustup toolchain install
  cargo fmt --all --check
  cargo clippy --workspace --all-targets --locked -- -D warnings
  cargo test --workspace --locked
  node crates/mc-native/build-local.mjs
  ;;
test)
  npm ci --ignore-scripts
  npx vitest run tests/history-native.test.ts
  ;;
esac

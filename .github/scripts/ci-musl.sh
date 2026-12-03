#!/bin/sh
# CI only: run inside an Alpine container (musl libc) with the checkout mounted at /w.
# Installs the toolchain pinned in rust-toolchain.toml through Alpine's rustup package, because
# Alpine's own Rust is not that version, then runs the cargo gates.
set -eu
owner="$(stat -c %u:%g /w)"
trap 'chown -R "$owner" /w' EXIT

apk add --no-cache build-base rustup >/dev/null
export RUSTUP_HOME="$RUST_HOME/rustup" CARGO_HOME="$RUST_HOME/cargo"
export PATH="$CARGO_HOME/bin:$PATH"
rustup-init -y --no-modify-path --default-toolchain none --profile minimal
rustup toolchain install
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked

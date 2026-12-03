# Contributing to Mission Control

## Set up

Use the Node version in [`.nvmrc`](./.nvmrc). Install Rust with [rustup](https://rustup.rs) and `wasm-pack` (`cargo install wasm-pack --locked`): `npm run build` compiles `engine/` to WebAssembly, so `npm run check` and `npm start` need both. `rustup` installs the toolchain and Wasm target pinned in [`rust-toolchain.toml`](./rust-toolchain.toml) on first use. Run `npm ci`, then `npm start`. See [From Source](./README.md#from-source) for the local URL and launch options. Install a supported agent CLI if you need to run a workflow.

## Submit a change

1. Open an issue to discuss changes beyond a small fix.
2. Branch from `main` and keep each pull request focused on one change.
3. For a user-facing change, run `npm run changeset` and describe the change for the changelog. For docs or tooling changes that need no release, run `npm run changeset -- --empty` to satisfy the changeset check.
4. Run `npm run check` before pushing. It runs the same quality gate as [CI](./.github/workflows/ci.yml). If you touched Rust, also run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked` and `cargo deny check` (the [Rust workflow](./.github/workflows/rust.yml) runs them on every platform).
5. Sign off your commits with `git commit -s` for the Developer Certificate of Origin ([DCO](https://developercertificate.org)).
6. Open a PR against `main` using the [pull request template](./.github/PULL_REQUEST_TEMPLATE.md).

Repository-specific instructions for coding agents are in [AGENTS.md](./AGENTS.md).

## Change bundled policy

Discuss behavioral changes to [`kernel/`](./kernel/) or [`skills/`](./skills/) in an issue before submitting a PR. These directories contain policy and skills shipped with Mission Control.

A running Mission Control instance keeps its policy, skills, and personal memory under `HARNESS_ROOT`. Use the instance's proposal tools for changes to its local policy or skills. The [workflow policy](./kernel/workflow-policy.md#mrpr-creation) governs PRs and MRs for tasks run through Mission Control.

## License

This project is licensed under the [MIT License](./LICENSE). See [NOTICE](./NOTICE) for attribution.

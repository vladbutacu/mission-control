---
"@vladbutacu/mission-control": patch
---

Add the Rust workspace (`engine/` for WebAssembly, `server/` for the Axum front) and build the Wasm package as part of `npm run build`. Building from source now needs Rust and `wasm-pack`; the published package is unchanged.

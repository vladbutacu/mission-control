---
"@vladbutacu/mission-control": patch
---

Command palette search now runs in a Rust (WebAssembly) engine inside a Web Worker. Ranking is unchanged. The worker and the .wasm load only when the palette opens.

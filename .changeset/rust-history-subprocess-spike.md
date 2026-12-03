---
"@vladbutacu/mission-control": patch
---

Add an optional Rust executable for the operational history page query. It is off by default and falls back to the TypeScript scan when the binary is missing or fails. Turn it on with `MC_NATIVE_HISTORY=1` and `MC_NATIVE_HISTORY_BIN`. Measurements show it is slower than the TypeScript scan, so nothing changes for users.

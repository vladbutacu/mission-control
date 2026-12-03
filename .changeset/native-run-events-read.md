---
"@vladbutacu/mission-control": patch
---

Add an optional native reader for run events (`events.ndjson`), used by the run replay stream and the task usage report. It is off by default (`MC_NATIVE_RUN_EVENTS=1` turns it on) and any failure uses the TypeScript reader.

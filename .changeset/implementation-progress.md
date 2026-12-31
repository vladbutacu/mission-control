---
"@vladbutacu/mission-control": patch
---

Mission Control can resume unfinished local implementations automatically when the agent reports progress and the workspace contains new edits. Repeated edits stop for inspection. Setup retries no longer consume the allowance for reviewed edits.

When verification times out under heavy host load, Mission Control can wait for load to ease and retry once on the same saved edits. The agent must report passing results for the deferred checks before submitting.

When a reviewer requests changes, the author receives the task, saved plan, loaded skill and findings together. Retries for that review start with a fresh allowance.

Local reviewers report checks that require a published PR and later manual verification separately. Missing evidence required for local review still blocks publication.

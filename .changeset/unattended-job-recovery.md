---
"@vladbutacu/mission-control": patch
---

Keep scheduled jobs from timing out during Mac sleep and flag interrupted runs for review so they no longer block plugin updates. Unattended agents can read Mission Control data within their project without interactive approval. Failed tool calls now block the review and preserve its backlog.

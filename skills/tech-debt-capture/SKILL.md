---
name: tech-debt-capture
description: Append a debt item so autonomy queues a synthetic task for it.
---

# Tech Debt Capture

Use `tech_debt_capture({title, description, targets?, projectId?})` for a concrete follow-up outside the current task. Check for an existing item. Describe the affected surface, evidence, impact and verification so another agent can act on it. Use the current project's ID for project-specific debt. Keep raw source and transcripts out of shared records.

---
name: technical-investigation
description: Explore the codebase and architecture to produce an actionable technical plan.
---

# Technical Investigation

Read the ticket and any approved plan. Trace actual entry points, callers, tests and config in the worktree. Check prior decisions with `gbrain_search` and prior attempts with `read_run`.

Name the affected files, APIs, migrations and failure modes. Follow the step's requested artifact format. For a read-only investigation, stay in the prepared workspace, inspect existing evidence and keep the worktree intact. Fill every heading in this template and submit it in the requested plan envelope (`<proposed_plan>` or `FINAL_PLAN:` for marker-based steps).

```markdown
## Reproduction
<observed failure and how to reproduce it>
## Root Cause
<supported cause, or clearly labeled hypothesis>
## Evidence
<specific observations and source locations>
## Affected Surface
<files, callers and behavior impacted>
## Test Strategy
<ordered checks that would demonstrate the fix>
## Confidence
<level, evidence and remaining uncertainty>
```

For ordinary investigation turns without a prescribed artifact, report **Approach**, **Files**, **Risks** and **Verification**. Capture unrelated follow-ups with `tech_debt_capture`.

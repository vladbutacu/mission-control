---
name: code-review
description: Review another agent's pushed branch. Emit a structured verdict.
---

# Code Review

Use the review profile and author revision supplied by the step. Keep the worktree and forge read-only.

Apply the supplied review profile to the attached diff. It defines the evidence threshold, permitted line comments and JSON verdict. Request changes for substantiated critical, high or medium findings. Return an empty comments array when the inspected diff has no findings.

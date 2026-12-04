---
"@vladbutacu/mission-control": patch
---

Fix two data-safety bugs in file updates. A waiter can no longer remove a live lock while clearing a stale one, so two processes cannot hold one lock. A record that cannot be parsed is now kept as `<file>.corrupt-<time>` with a warning, instead of being overwritten with the fallback.

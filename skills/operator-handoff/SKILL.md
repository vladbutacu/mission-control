---
name: operator-handoff
description: Final-message template. Reviewer and operator both read this.
---

# Operator Handoff

End an author turn with this handoff. Report only completed actions and observed verification.

```
**Pushed.** <branch> · <commit count> · <summary>
**Verified.** <commands and results>
**Open.** <unfinished work>
**Watch.** <residual risk or debt>
**Next.** <one concrete next step>
```

For non-repository work, or when nothing was pushed, begin with `**Changed.**` and the files or artifacts affected. Use `tech_debt_capture` for actionable follow-ups. A reviewer turn uses the review verdict schema.

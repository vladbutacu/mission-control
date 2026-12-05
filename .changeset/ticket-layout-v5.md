---
"@vladbutacu/mission-control": minor
---

Rework the ticket screen: the conversation takes 60% of the width and the side column holds the approved plan, the agent row and the live run; from 2200px the live run gets its own column. The plan shows a short summary and Changes list, and "Show full plan" renders it as markdown without the code fence and `<proposed_plan>` wrapper. The request, why the workflow was chosen, ticket facts, reviews, timeline and usage move to a "Request and details" sheet. An Implement retry that ended without a commit reads "Retry 1 of 2 · no commit yet" in the chat and the state line, and the stopped state reads "Implement stopped: no new commit". Esc now closes read-only edit dialogs on the first press.

---
name: harness-skill-author
description: Author a new skill via propose_skill with the standard structure.
---

# Harness Skill Author

Use `list_skills` and `read_skill` to check for an existing skill covering the repeated task.

For an operator-owned skill, choose a lowercase, dash-separated name. Write a short playbook with sections **When to use**, **How**, **Anti-patterns** and **Programmatic surface**. Submit `propose_skill({name, description, body, rationale})` with the body only. Mission Control adds the frontmatter. For an AgentKit skill, identify its release, observed revision and evidence in the proposal so the maintainer can review the upstream change.

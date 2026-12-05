---
name: add-agent-cli
description: How to register a new agent CLI tool and model pool in the harness config.
---

# Add an Agent CLI

For an approved tool configuration change, verify the CLI binary and its supported flags. Open **Settings → Tools & model pools**, or use the agent-config endpoints. Choose a unique tool ID, the matching built-in adapter for its wire protocol, or a generic command template using the supported `{prompt}`, `{model}`, `{cwd}`, `{effort}` and `{session}` substitutions.

Add an enabled model pool with its own ID and a matching `toolId`. Set the intended author or reviewer capabilities, model arguments, quality weight, tier and usage type. A quota needs an actual period and limit. Use `usage-only` or `unavailable` for providers without a measured quota. Check profile capability and quality eligibility. Keep credential values out of the ticket, and preserve built-in tools and pools.

The local API accepts `PUT /api/agent-config/tools`, `/pools` and `/profiles` under the same prefix. Inspect the active configuration before making changes.

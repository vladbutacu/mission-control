---
title: Connect a Git provider
description: Add GitHub or GitLab so workflow steps can open PRs or MRs.
order: 2
---

# Connect a Git provider

Git providers are optional. Without one, Mission Control still runs local tasks, checks, memory and reviews. Connect a provider only when you want workflow steps to open PRs or MRs.

## Steps

1. Open **Connectors**.
2. For GitHub, run `gh auth login`, or add a token with `repo` scope.
3. For GitLab, add a token with `api` scope.

The workflow's `create_merge_request` step opens the PR or MR. Ad-hoc shell commands do not.

## Where tokens live

Provider tokens are stored through the vault backend set by `HARNESS_VAULT`: `keychain`, `file` or `memory`. See [Configuration](../reference/configuration.md#environment-variables).

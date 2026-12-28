# Contributing to Mission Control

## Set up

Use the Node version in [`.nvmrc`](./.nvmrc). Run `npm ci`, then `npm start`. See [From Source](./README.md#from-source) for the local URL and launch options. Install a supported agent CLI if you need to run a workflow.

## Submit a change

1. Open an issue to discuss changes beyond a small fix.
2. Branch from `main` and keep each pull request focused on one change.
3. For a user-facing change, run `npm run changeset` and describe the change for the changelog. For docs or tooling changes that need no release, run `npm run changeset -- --empty` to satisfy the changeset check.
4. Run `npm run check` before pushing. It runs lint, type checks, unit tests, unused code checks and builds. [Pull request CI](./.github/workflows/ci.yml) also checks offline tooling, splits integration tests across two jobs, tests the packed installation on Linux, and checks startup from source on Node 26. The [macOS workflow](./.github/workflows/macos.yml) runs Assistant and packed installation tests on pushes to `main` and on demand. It does not block merges or releases. The [release workflow](./.github/workflows/release.yml) verifies that the merged tree passed CI and reruns checks when it cannot reuse that result.
5. Sign off your commits with `git commit -s` for the Developer Certificate of Origin ([DCO](https://developercertificate.org)).
6. Open a PR against `main` using the [pull request template](./.github/PULL_REQUEST_TEMPLATE.md).

Repository-specific instructions for coding agents are in [AGENTS.md](./AGENTS.md).

## Change bundled policy

Discuss behavioral changes to the [bundled kernel policy](./kernel/) or Mission Control’s built-in harness skills in an issue before submitting a PR. Contribute reusable workflow skills to AgentKit. [AgentKit contributing guide](https://github.com/VladButacu/agentkit/blob/main/CONTRIBUTING.md)

A running Mission Control instance keeps its policy, skills, and personal memory under `HARNESS_ROOT`. Use the instance's proposal tools for changes to its local policy or skills. The [workflow policy](./kernel/workflow-policy.md#mrpr-creation) governs PRs and MRs for tasks run through Mission Control.

## License

This project is licensed under the [MIT License](./LICENSE). See [NOTICE](./NOTICE) for attribution.

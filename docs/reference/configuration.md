---
title: Configuration
description: Environment variables, the runtime state directory, local-first defaults and the npm commands.
order: 1
---

# Configuration

Mission Control reads a few environment variables and keeps its state outside the source checkout.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4827` | HTTP port. |
| `HARNESS_SAM_CONFIG` | Unset | Path to a private [Sam startup file](../guides/sam.md#startup-configuration). You can also choose a provider in Settings. |
| `HARNESS_ROOT` | Platform default | Runtime state directory. |
| `HARNESS_AUTONOMY` | `1` | Enables scheduled autonomy jobs. Set `0` to disable. |
| `HARNESS_INTERACTIVE` | `1` | Interactive PTY and TUI for plan and authoring steps. Set `0` to force headless for those steps too. |
| `HARNESS_PROJECTS_ROOT` | Settings value | Root used for target suggestions. |
| `HARNESS_VAULT` | Platform default | Connector token store: `keychain`, `file` or `memory`. |

The server binds to loopback (`127.0.0.1`) only. It rejects requests with an unexpected Host or Origin header.

## Runtime state

Runtime state is not stored in the source checkout by default. Mission Control uses a platform-standard state directory:

| Platform | Directory |
| --- | --- |
| macOS | `~/Library/Application Support/mission-control` |
| Linux | `$XDG_DATA_HOME/mission-control`, or `~/.local/share/mission-control` |
| Windows | `%APPDATA%\mission-control` |

It holds settings, tasks, runs, generated indexes, seeded policies, project memory and connector state.

## Local-first defaults

- Source repositories are selected explicitly as projects.
- Project memory is local and gitignored.
- Agent CLIs may contact their own providers, according to how those tools are configured.
- Git provider tokens are stored through the configured vault backend.

## npm commands

Run these from a source checkout.

| Command | Description |
| --- | --- |
| `npm start` | Build the UI and start with real agents. |
| `npm run build` | Build the browser UI. |
| `npm test` | Run unit tests. Pass exact test paths after `--` to select files from either suite. |
| `npm run test:related -- src/path.ts` | Select tests from both suites through their imports. |
| `npm run test:integration` | Run integration tests, including storage, server and Git workflows. |
| `npm run test:all` | Run both suites sequentially. |
| `npm run check` | Run lint, type checks, unit tests, knip and both builds. |

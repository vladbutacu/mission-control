# Mission Control

https://github.com/user-attachments/assets/efb8b8bd-3b10-4145-8d1c-4260a35c4e6a

[![npm version](https://img.shields.io/npm/v/@vladbutacu/mission-control)](https://www.npmjs.com/package/@vladbutacu/mission-control) [![CI](https://github.com/vladbutacu/mission-control/actions/workflows/ci.yml/badge.svg)](https://github.com/vladbutacu/mission-control/actions/workflows/ci.yml) [![CodeQL](https://github.com/vladbutacu/mission-control/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/vladbutacu/mission-control/actions/workflows/github-code-scanning/codeql) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/vladbutacu/mission-control/badge)](https://scorecard.dev/viewer/?uri=github.com/vladbutacu/mission-control) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Mission Control is a local-first control panel for running AI coding agents against your own repositories. It turns a request into a scoped ticket, routes that ticket through a workflow, keeps local project memory, and can hand completed work to PR or MR creation when you connect a Git provider.

For plan and authoring steps, agents such as Claude Code and Codex can open their real terminal UI inside the ticket. Work with the agent and select **Done** when the step is finished. Review and remediation run without an interactive terminal. ACP agents stream their replies into the ticket.

It is designed for agentic workflows you can inspect: projects run from local checkouts, runtime state lives outside the checkout, and connectors are optional. Agents may send task context, including code, to their configured model provider.

## What You Can Do

- [Use Sam](#configure-sam) to review your calendar, track follow-ups and set reminders.
- Add local git repositories as projects and keep tasks scoped to a real repo.
- Run workflows for bug fixes, features, docs, incident response, frontend changes, research, and more.
- Use Claude Code, Codex, Grok, OpenCode, Kiro, Cursor, or [FreeHand](./docs/getting-started/install.md#freehand).
- Work in a supported live agent terminal on plan and authoring steps. Select **Done** to advance or **Block** to stop.
- [Route each step by model tier and cost](./docs/guides/model-routing.md) and compare runs in **Metrics**.
- Watch workflow graph progress, handoff notes, checks, and review status for automated steps.
- Keep durable local memory for each project.
- Connect GitHub or GitLab when you want Mission Control to open PRs or MRs.

## Interactive Agent Terminal

Human-facing steps and machine-facing steps use different runners on purpose.

| Step kind | Mode | What you get |
| --- | --- | --- |
| Plan / conversation, implementation `agent_turn` | **Interactive** | Real PTY + agent TUI in the ticket (xterm in the UI). Harness prompt, model, effort, and plan/execute mode match what headless would use. Operator **Done** advances the step; **Block** stops it. Quitting the CLI alone does not finish the workflow. |
| Review, checks remediation, classify | **Headless** | A non-interactive CLI invocation streams output into the run log. |
| Eligible turns with ACP agents | **ACP** | Structured replies and activity stream into the ticket. |

Why both exist:

- **Planning and implementation** benefit from the real TUI: you can answer questions, steer mid-turn, and see the agent work the same way you would in a terminal.
- **Review and automation** should not wait on a human sitting in a TUI. Headless keeps the pipeline moving.

The interactive session is started by the harness (one session per turn). The UI attaches to that session; it does not spawn a second empty agent.

Disable interactive mode for all steps with `HARNESS_INTERACTIVE=0` if you need fully headless runs (for example in constrained environments).

## Quick Start

Install globally from npm, then open the local app:

```sh
npm install -g @vladbutacu/mission-control
mission-control
```

Open the `file://` link printed at startup. Reopen it after a server restart.

Prefer not to install globally? Run it on demand:

```sh
npx @vladbutacu/mission-control
```

### Run in the background on macOS

If Mission Control is running, shut it down first. Then run this in Terminal.

```sh
npm install -g @vladbutacu/mission-control && mission-control app install
```

- `npm install -g @vladbutacu/mission-control` installs the package and makes the `mission-control` command available.
- `mission-control app install` creates a Finder shortcut with the Mission Control icon and sets up the background service. The service starts immediately and at login.

The `&&` runs the second command only if npm finishes successfully. Open **Mission Control** from your Applications folder. Closing Terminal or your browser leaves it running. The locally generated shortcut requires no Apple signing, notarization, or developer account. [Manage the background service](./docs/getting-started/install.md#run-as-a-macos-app).

## First Run

The app opens with an inline setup checklist instead of a blocking wizard. A good first pass is:

1. Install a supported agent CLI on your `PATH`.
2. Add a project with the `+` next to **Projects** in the sidebar.
3. Open **Settings -> Agents** and choose your preferred agent. Open **Tools & models** to check model tiers and billing.
4. Optional: open **Connectors** and add GitHub or GitLab only if you want PR or MR workflows.
5. Open a project and run one of its quickstarts (for example a planning or feature workflow).
6. On the plan step, open the **Step** panel. If an interactive terminal opens, work with the agent there and select **Done** when finished.

## AgentKit skills

Open **Settings → Plugins → AgentKit** to check for a release, install it, or update it. Mission Control can also use an existing installation at `~/.agentkit` or `HARNESS_AGENTKIT_ROOT`. Updating a shared installation creates a managed copy for Mission Control. Before uninstalling a managed copy or disconnecting a shared one, you can review which workflows depend on it.

**Settings → Skills** shows where each skill comes from. Mission Control provides its harness operations, including Add an Agent CLI. Reusable practices come from AgentKit. Some workflow steps use both. You can create a local skill to override a workflow binding. **Compare for Code Feature planning** runs a matched fixture comparison and opens a proposal for review.

## Prerequisites

- Node.js `>=22.19.0` and npm `>=10`.
- git on your `PATH`.
- For CLI agents, install the chosen runtime, such as `claude`, `codex`, `grok`, `opencode`, or an ACP-compatible tool.
- Optional for GitHub: `gh auth login` or a token with `repo` scope.
- Optional for GitLab: a token with `api` scope.

The published package runs compiled JavaScript. Building from source additionally follows the repo's `.nvmrc` and Vite requirements. Running from source (`npm start`, `./mc`) runs TypeScript with strip-only mode, so `src/` uses erasable syntax only (no parameter properties, enums or namespaces).

## From Source

```sh
npm install
npm start
```

Open the `file://` link printed at startup. Reopen it after a server restart. Press `Ctrl+C` to stop.

On macOS and Linux, `./mc` is a shorthand for `npm start`.

## Commands

| Command | Description |
| --- | --- |
| `npm start` | Build the UI and start with real agents. |
| `npm run build` | Build the browser UI. |
| `npm test` | Run unit tests. Pass exact test paths after `--` to select files from either suite. |
| `npm run test:related -- src/path.ts` | Select tests from both suites through their imports. |
| `npm run test:integration` | Run integration tests, including storage, server and Git workflows. |
| `npm run test:all` | Run both suites sequentially. |
| `npm run check` | Run lint, type checks, unit tests, knip and both builds. |

### Stopping Mission Control

Stop the running server gracefully (it terminates all in-flight agent processes, stops the daemon, and closes the UI):

```sh
mission-control stop
```

You can also use `Ctrl+C` in the terminal running it or choose **Shut down Mission Control** in **Settings → About**. After a shutdown, reopen Mission Control.app or run `mission-control` for a terminal session.

## Runtime State

Runtime state is not stored in the source checkout by default. Mission Control uses a platform-standard state directory:

- macOS: `~/Library/Application Support/mission-control`
- Linux: `$XDG_DATA_HOME/mission-control` or `~/.local/share/mission-control`
- Windows: `%APPDATA%\mission-control`

The runtime state directory contains settings, tasks, runs, generated indexes, seeded policies, project memory, and connector state. If startup requests a [project notes upgrade](docs/getting-started/install.md#upgrade-project-notes), review the counts before confirming. Earlier versions cannot reopen upgraded state.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4827` | HTTP port. |
| `HARNESS_ROOT` | Platform default | Runtime state directory. |
| `HARNESS_SAM_CONFIG` | Unset | Path to the private [Sam configuration](#configure-sam). Sam is off by default. |
| `HARNESS_AUTONOMY` | `1` | Enables scheduled autonomy jobs. Set `0` to disable. |
| `HARNESS_INTERACTIVE` | `1` | Interactive PTY/TUI for plan and authoring steps. Set `0` to force headless for those steps too. |
| `HARNESS_EXECUTION_ENV` | `native` | `native` runs against host paths; `container` expects task targets under `HARNESS_PROJECTS_ROOT`. |
| `HARNESS_PROJECTS_ROOT` | Settings value | Root used for target suggestions and container-accessible project paths. |
| `HARNESS_VAULT` | Platform default | Connector token store: `keychain`, `file`, or `memory`. |

Mission Control is for a trusted personal machine. It listens only on `127.0.0.1`. Keep the launch file and [API token](./docs/reference/interfaces.md#access-rules) private. Other local software and accounts must be trusted.

### Isolated project execution

Open a project and select **Execution profile** to preview and approve a Docker image pinned by digest, network access, credential variable names, and resource limits. Install the agent CLI and required project tools in the image. The image must already exist in the local Docker engine. Credentials are read from the selected environment variables at launch and are never saved in the profile.

| Host | Headless | Interactive | ACP |
| --- | --- | --- | --- |
| Linux | Local Linux Docker engine | Uses headless execution | Unavailable |
| macOS | Docker Desktop Linux engine | Uses headless execution | Unavailable |
| Windows | Unavailable | Unavailable | Unavailable |

An isolated project requires a non-root host user and a local Docker socket with memory, CPU and process limits. Planning and review mount the workspace read-only. Coding turns can edit workspace files. Each container uses a private copy of Git metadata. The agent has no host home or Mission Control tool mounts. Network access is disabled unless the operator approves bridge networking. Bridge networking permits access to reachable network services, including host services exposed to the container.

Checks run without credentials or network access. Host hooks and dependency installation are unavailable for isolated projects. Use a clean Git configuration without executable hooks, filters or credential helpers, including in system and global settings. Leave workspace edits unstaged so Mission Control can commit them. Put required dependencies in the image or prepare them in the workspace before starting. The workspace itself is accessible to the agent, so keep secrets out of it. Container cleanup is attempted after completion, cancellation and timeout. Native execution remains available for projects without an approved profile.

To exercise the live isolation test, set `MC_TEST_DOCKER_IMAGE` to a locally available digest pinned image containing Node.js and run the isolated execution test.

## Configure Sam

Sam is an optional personal assistant. You can chat, compare figures in a chart and confirm reminders without connecting any accounts.

1. Open **Settings → Agents → Assistant → Set up Assistant** on the computer running Mission Control.
2. Choose a **Pi profile** or a **Custom endpoint**. Select **Test connection**, then **Preview**. Check where your data will go before you select **Save**.
3. Open **Assistant** in the sidebar. Try “Remind me tomorrow at 11:15 to send the review notes.”

The [Sam guide](./docs/guides/sam.md) covers memory, schedules, Gmail, Google Calendar and privacy. For a file-based setup, see the [advanced JSON configuration](./docs/guides/sam.md#startup-configuration).

## Architecture

```text
src/
├── agents/       # Agent configuration, capabilities, optimization, runtime helpers
├── autonomy/     # Scheduled autonomy jobs and proposal generation
├── connectors/   # GitHub/GitLab connector state and operations
├── core/         # Projects, tasks, settings, workflows, checks, shared types
├── daemon/       # Task turn processing and workflow advancement
├── mcp/          # MCP tools exposed to agents
├── memory/       # Project notes, revision history and activity search
├── runners/      # Interactive (PTY), headless, and ACP runner implementations
├── server/       # HTTP routes, WebSocket terminal attach, app server
├── terminal/     # PTY session manager, interactive launch, WS protocol
└── ui/           # Preact browser UI (including xterm step pane)

workflows/        # YAML workflow definitions
kernel/           # Seeded policy documents
tests/            # Unit and integration tests
```

The HTTP routes and MCP tools are listed in [`docs/reference/interfaces.md`](./docs/reference/interfaces.md).

The main loop is:

1. A project-scoped ticket is created from intake or a quickstart.
2. The daemon resolves the workflow step and agent (and interactive vs headless mode).
3. For plan/authoring steps, the interactive runner opens a real agent TUI in a PTY; the UI attaches over WebSocket. For review and automation, the headless runner runs print/exec and streams logs.
4. Operator **Done** / **Block** (interactive) or process exit (headless) completes the turn into durable run state.
5. Checks, review, handoff, and PR/MR creation advance through workflow steps.

## Connectors

Git providers are optional. Without connectors, Mission Control can still run local tasks, checks, memory, and reviews. Add connectors only when you want workflow steps to open PRs or MRs.

- GitHub: use `gh auth login` or add a token in **Connectors**.
- GitLab: add a token in **Connectors**.

Workflow PR/MR creation is handled by the `create_merge_request` step, not by ad-hoc shell commands.

## Local-First Notes

- Source repositories are selected explicitly as projects.
- Project memory is local and gitignored.
- Agent CLIs may contact their own providers according to how those tools are configured.
- Git provider tokens are stored through the configured vault backend.

## Contributing

Run the full gate before opening a change:

```sh
npm run check
```

For targeted work, prefer the closest test first, then run the full gate before handoff. Tests that create harness state should use temporary roots and `ensureHarnessRepository(root)` rather than ambient runtime state.

## Policy Documents

Seeded operating policies live in:

- [`kernel/operating-principles.md`](./kernel/operating-principles.md)
- [`kernel/autonomy-policy.md`](./kernel/autonomy-policy.md)
- [`kernel/memory-policy.md`](./kernel/memory-policy.md)

These documents are copied into runtime state and used by the harness and agents.

## Support

- Bugs and feature requests: [GitHub Issues](https://github.com/VladButacu/mission-control/issues).

## License

This project is open source under the MIT License. See [`LICENSE`](./LICENSE) for the full terms.

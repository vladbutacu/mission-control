# Mission Control

https://github.com/user-attachments/assets/efb8b8bd-3b10-4145-8d1c-4260a35c4e6a

[![npm version](https://img.shields.io/npm/v/@vladbutacu/mission-control)](https://www.npmjs.com/package/@vladbutacu/mission-control) [![CI](https://github.com/vladbutacu/mission-control/actions/workflows/ci.yml/badge.svg)](https://github.com/vladbutacu/mission-control/actions/workflows/ci.yml) [![CodeQL](https://github.com/vladbutacu/mission-control/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/vladbutacu/mission-control/actions/workflows/github-code-scanning/codeql) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/vladbutacu/mission-control/badge)](https://scorecard.dev/viewer/?uri=github.com/vladbutacu/mission-control) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Mission Control is a local-first control panel for running AI coding agents against your own repositories. It turns a request into a scoped ticket, routes that ticket through a workflow, keeps local project memory, and can hand completed work to PR or MR creation when you connect a Git provider.

For plan and authoring steps, agents such as Claude Code and Codex can open their real terminal UI inside the ticket. Work with the agent and select **Done** when the step is finished. Review and remediation run without an interactive terminal. ACP agents stream their replies into the ticket.

It is designed for agentic workflows you can inspect: projects run from local checkouts, runtime state lives outside the checkout, and connectors are optional. Agents may send task context, including code, to their configured model provider.

## What You Can Do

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

## Configure Sam

Sam uses the model you choose. Run Mission Control on the computer where you open the dashboard. The model can run there, on another machine, or at a hosted service. Mission Control requires Pi agent core and SQLCipher even when Sam is off.

Save a private JSON file outside the checkout and Mission Control state. Set `baseUrl` to the API root and `model` to the model ID your server accepts.

```json
{
  "inference": {
    "api": "openai-completions",
    "baseUrl": "http://127.0.0.1:8080/v1",
    "model": "my-model"
  }
}
```

Choose **Settings → Assistant → Set up Assistant** to review and save a provider. Mission Control reopens that provider on restart. To use a startup file, launch Mission Control with the following command and select **Assistant** in the sidebar.

```sh
HARNESS_SAM_CONFIG="$HOME/.config/mission-control/sam.json" mission-control
```

From a checkout, use `npm start` in place of `mission-control`. For a new macOS app installation, use `mission-control app install` instead. The app remembers the configuration path and any explicit Pi profile directory. Use `apiKeyFile` for a service that needs a key. The installer does not copy credentials or shell variables containing keys.

- For a hosted service, set its HTTPS API root, choose `openai-responses` or `openai-completions`, and set `apiKeyFile` to a private text file or `apiKeyEnv` to the name of an environment variable. Keep keys out of JSON. HTTP outside loopback requires an explicit `allowInsecureHttp: true` and sends the key and content unencrypted.
- To reuse a Pi profile, replace the `inference` object with `{"piProvider":"provider-name","model":"model-id"}`. Sam reads the matching entry from `models.json` and its API key from `auth.json` in `PI_CODING_AGENT_DIR` or `~/.pi/agent`. It never runs credential commands. You can override `api`, `reasoning`, `contextWindow` and `maxTokens` for the chosen model.
- Set the top-level `timeZone` to an IANA zone to override the computer’s time zone. Relative file paths resolve from the JSON file.

### Connect Gmail or Google Calendar

1. Open **Settings → Connectors** and choose **Gmail** or **Google Calendar**. Both work with Sam turned off.
2. Select **Sign in with Google**, choose an account and approve access. Sign in separately for each service. Choose **New account** to add another.
3. For Calendar, open **Access** and select the calendars you want to share. You can include shared calendars you can read.
4. To use a source in chat, open **Access**, check the displayed model and destination, enable **Allow Sam to read** and save. Sam needs a model that supports function calls. It can search and read mail and list events. It cannot send mail or change events.
5. To have Sam check for changes with Chat closed, enable **Monitor changes in the background** for that account. While Mission Control runs, Sam checks for new mail and changes to selected calendars about every five minutes. Check **Access** for the last successful check or any gaps.

Mission Control stores Google credentials in the connector vault. Sam sends your questions, eligible chat history, saved context and requested results to the chosen endpoint. Monitoring also sends changes and related evidence for review. In **Inbox**, open a suggestion to see its source, discuss it or dismiss it. You can edit proposed emails and event times locally. Google access remains read-only.

Use **Sources** in Sam to return to Settings. In **Access**, turn off monitoring to keep only interactive reads, turn off sharing to stop future reads or choose **Disconnect** to remove the account from that connector. If another connector uses the same Google account, Mission Control keeps its access intact.

### Use memory and reminders

Ask Sam to remember a fact, track a follow-up or remind you at a particular time. Review and confirm the proposal in Chat. Use **Memory** to correct or forget saved items. Saved items and schedules belong to the current model and set of account permissions. Check them before changing access.

**Schedule** shows reminders and missed alerts. A focused Sam window can show an alert. On macOS, the running Mission Control service can also request a generic desktop alert when the browser is closed. A sleeping Mac checks overdue reminders after waking. **Sent to macOS** records a handoff. Notification settings and Focus determine whether you see the alert. Other platforms require a focused Sam window. Quiet hours run from 22:00 to 08:00 in the configured time zone. The 08:30 briefing groups open Inbox items. You can also ask for a recurring count of open Inbox items and follow-ups, then pause or remove it in Schedule. Recurring reviews run inside Mission Control for up to 60 runs or 30 days.

Chat stays encrypted until you clear it. The default storage directory is `~/.local/share/mission-control-sam`. Set `dataDirectory` to change this location. Keep it private because it holds the database and its key. Each endpoint, model, key, Google account and permission selection has separate history. **Delete** removes one chat. **Clear all chats** permanently deletes every chat and draft in the current assistant profile. There’s no recovery backup. The model provider may have its own retention policy.

#### Google sign-in for publishers

Register one [Google Desktop app](https://developers.google.com/identity/protocols/oauth2/native-app) for Mission Control. Enable the Gmail and Google Calendar APIs, configure consent and complete the applicable [Google verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) before public distribution. [Gmail read access](https://developers.google.com/workspace/gmail/api/auth/scopes) is restricted. Include any transfer of mail to hosted models in the review.

Set the GitHub Actions repository variable `HARNESS_GOOGLE_CLIENT_ID` to the public desktop client ID. The release build embeds the ID. Keep secrets, client JSON and user tokens out of the release. For local development, set the same variable before `npm start` or `npm run build:server`.

For private builds without a publisher ID, an operator can use **Advanced setup → Import client JSON** once for both connectors or set `"google": {"clientFile":"desktop.json"}` beside `inference` in Sam’s configuration.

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

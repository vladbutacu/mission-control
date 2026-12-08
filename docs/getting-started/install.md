---
title: Install
description: Check the prerequisites, then install, start and stop Mission Control.
order: 1
---

# Install

Install Mission Control from npm, or run it from a source checkout.

## Prerequisites

- Node.js `>=22.6` and npm `>=10`.
- git on your `PATH`.
- For CLI agents, install the chosen runtime, such as `claude`, `codex`, `grok`, `opencode`, or an ACP-compatible tool.
- Optional, for GitHub: `gh auth login`, or a token with `repo` scope.
- Optional, for GitLab: a token with `api` scope.

## Install from npm

Install globally, then start the app:

```sh
npm install -g @vladbutacu/mission-control
mission-control
```

Open `http://127.0.0.1:4827`.

To run it without a global install:

```sh
npx @vladbutacu/mission-control
```

The published package runs compiled JavaScript.

## Run as a macOS app

Stop any running Mission Control server, then run this in Terminal.

```sh
npm install -g @vladbutacu/mission-control && mission-control app install
```

- `npm install -g @vladbutacu/mission-control` installs the package and its command.
- `mission-control app install` creates a local shortcut with the Mission Control icon and starts the background service. Setup runs only if npm succeeds.

The shortcut requires no Apple signing or notarization.

Open **Mission Control** from your Applications folder or Spotlight. It opens the dashboard in your browser. Mission Control starts when you log in and keeps running when you close Terminal or the browser. After a shutdown, open the app again to restart it.

Use `mission-control app status` for service status and `mission-control app logs` for recent server output. `mission-control app uninstall` removes the app and login service while keeping your Mission Control data.

## Run from source

```sh
npm install
npm start
```

Open `http://127.0.0.1:4827`. Press `Ctrl+C` to stop.

On macOS and Linux, `./mc` is a shorthand for `npm start`. Running from source uses the Node version in `.nvmrc` and runs TypeScript in strip-only mode, so `src/` uses erasable syntax only: no parameter properties, enums or namespaces.

## FreeHand

Install a [FreeHand release with ACP support](https://github.com/microsoft/FreeHand#install) and verify that `freehand acp --help` works from your shell.

In Mission Control, open **Settings → Agents → Tools & models → FreeHand**. Select **Sign in… → Continue with ChatGPT** to open FreeHand's browser sign-in. The same dialog offers GitHub Copilot and OpenAI or Anthropic API keys. Copilot needs the [optional SDK](https://github.com/microsoft/FreeHand/blob/main/docs/copilot.md#install-and-sign-in). FreeHand manages the credentials and uses its default provider and model for new sessions unless you select a model in Mission Control.

Select **Re-scan** to list models from FreeHand's signed-in providers. Select **Add to pool** beside a model to make it available in Mission Control. The saved model keeps its provider, so models with the same ID from different providers stay separate.

Turn on **Enabled**, then select FreeHand for an execution step. FreeHand runs commands with your account's permissions. Choose another agent for steps that require read-only planning, classification, or review.

## Stop Mission Control

Stop the running server gracefully. This ends all in-flight agent processes, stops the daemon and closes the UI:

```sh
mission-control stop
```

You can also press `Ctrl+C` in the terminal that runs it, or choose **Shut down Mission Control** in **Settings → About**. The UI stays offline until you start the app again.

## Next step

Continue with [First run](./first-run.md). To change the port or the state directory, see [Configuration](../reference/configuration.md).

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

## Run from source

```sh
npm install
npm start
```

Open `http://127.0.0.1:4827`. Press `Ctrl+C` to stop.

On macOS and Linux, `./mc` is a shorthand for `npm start`. Running from source uses the Node version in `.nvmrc` and runs TypeScript in strip-only mode, so `src/` uses erasable syntax only: no parameter properties, enums or namespaces.

## Stop Mission Control

Stop the running server gracefully. This ends all in-flight agent processes, stops the daemon and closes the UI:

```sh
mission-control stop
```

You can also press `Ctrl+C` in the terminal that runs it, or choose **Shut down Mission Control** in **Settings → About**. The UI stays offline until you start the app again.

## Next step

Continue with [First run](./first-run.md). To change the port or the state directory, see [Configuration](../reference/configuration.md).

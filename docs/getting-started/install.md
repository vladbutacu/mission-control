---
title: Install
description: Check the prerequisites, then install, start and stop Mission Control.
order: 1
---

# Install

Install Mission Control from npm, or run it from a source checkout.

## Prerequisites

- Node.js `>=22.19.0` and npm `>=10`.
- Pi agent core and SQLCipher are required dependencies. Building native dependencies requires Python and a C++ toolchain. On Linux, install the OpenSSL development files too.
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

Open the `file://` link printed at startup. Reopen it after a server restart.

To run it without a global install:

```sh
npx @vladbutacu/mission-control
```

The published package runs compiled JavaScript.

## Upgrade project notes

Before upgrading from 0.23 to 0.24, stop Mission Control and close coding sessions. Keep the original state directory. Use the 0.24 CLI to create a backup outside that directory. The backup contains **plaintext project notes**. Store it privately.

```sh
mission-control backup create "$HOME/before-0.24.mcbk"
mission-control memory upgrade
```

If you use a custom state directory, set `HARNESS_ROOT` to it for both commands. Check the project and note counts before running the printed `--confirm` command. If the preview identifies invalid files, keep the backup, inspect the listed files and repeat the preview after correcting them. A change to the source invalidates the previous confirmation.

**Earlier versions cannot open the upgraded installation.** The upgrade keeps original files in project history. Before the switch, `mission-control memory upgrade --cancel` discards preparation and keeps the originals active. If the switch was interrupted, run the same approved command again to finish. Keep the state directory and its temporary sibling together.

### Recover a pre-upgrade backup

The 0.24 CLI can restore a backup created by 0.23 or by 0.24 before the upgrade. Choose a new, empty directory. Restore there and review the recovered counts before confirming the upgrade on that copy.

```sh
mission-control backup restore "$HOME/before-0.24.mcbk" "$HOME/mc-recovered"
HARNESS_ROOT="$HOME/mc-recovered" mission-control memory upgrade
```

Use the same `HARNESS_ROOT` for the printed confirmation and for startup. Verify the recovered projects and notes before resuming automation. A pre-upgrade backup contains the notes as they existed at backup time, including any you deleted later. It cannot recover subsequent edits.

To recover other state only, append `--without-project-notes` to the restore command. This leaves projects paused and skips the note upgrade. Review repository links and reconnect accounts before resuming work. Backups exclude credentials and external repositories.

If either command reports unowned notes under `data/memory/pages/`, keep the original untouched. Use the 0.23 CLI to restore the 0.23 archive into a fresh private directory. If you have only the stopped installation, make a private copy first. On that copy, set aside the unassigned files outside the state directory and leave the empty `pages` directory in place. Never assign those files to a project automatically. Set `HARNESS_ROOT` to the copy and repeat the 0.24 backup and upgrade steps.

For backups created **after** the upgrade, full recovery requires the original enrollment and unchanged notes. Set `HARNESS_ROOT` to the original installation while restoring into a fresh directory.

After upgrading, restart your coding session. Mission Control updates its own generated client settings. Check any custom policy or external MCP registration that still names an older server. Use the usual proposal review for local policy changes. If Grok reports a conflict, verify which installation owns the entry before removing it.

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

### Menu bar

Run `mission-control app menu` to enable the optional menu bar companion. It starts at login and can open Sam, Needs you, or a quick capture draft while the browser is closed. Choose separate shortcuts for Sam and Needs you in the menu. Choose **Off** to release either shortcut. Quick capture requires an explicit paste and Send; cancelling the draft does not submit it.

The indicator shows whether work needs attention. Stale, offline, or incomplete status means the menu cannot confirm that everything is clear. Run `mission-control app menu-off` to disable the companion. This removes its login registration and releases its shortcuts. Uninstalling the app also removes the companion.

### Upgrade the macOS app

Disable the companion with `mission-control app menu-off`, then shut down the service from **Settings → About** or run `mission-control stop` with the same `HARNESS_ROOT` used by the installed service. Upgrade the package at the same npm installation path used for the app. Open Mission Control again, then run `mission-control app menu` to re-enable the companion. Shortcut preferences and Mission Control data are retained.

If the package was already upgraded while the old service was running, run `mission-control app menu-off` followed by `mission-control app menu` to refresh the companion. If its menu says **Restart Mission Control**, shut down the service as above and reopen the app. The menu refreshes automatically after the service restarts.

## Run from source

```sh
npm install
npm start
```

Open the `file://` link printed at startup. Reopen it after a server restart. Press `Ctrl+C` to stop.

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

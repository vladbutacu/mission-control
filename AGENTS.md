# Mission Control repository instructions

Use [CONTRIBUTING.md](./CONTRIBUTING.md) when preparing a pull request or proposing a change to bundled policy.

## Code and tests

- Split a `src/` file approaching 500 lines before adding logic.
- Build new edit UI on the shared `EditDialog` and `EditRow` in `src/ui/shared/components/`. Do not add another dialog.
- Give tests that need harness state a disposable root from `mkdtemp` and initialize it with `ensureHarnessRepository(root)`. Never use ambient `HARNESS_ROOT`, which can point to an operator's live state.
- For domain test coverage, put the domain name in the test path, for example `tests/<domain>.test.ts`. Domain coverage is attributed by test path. Imports alone do not count.

## Catalog layouts

- Keep Connectors, Skills, and Workflows stacked through 1080px, including inside Settings. Start with content-sized rows and visible overflow. Apply desktop fill and clipping from 1081px so both the rail and detail stay visible on mobile.
- Use bounded scroll regions. Keep extra desktop height in the detail track so a short detail does not stretch the rail.
- Cover cascade and breakpoint invariants in `tests/ui.test.ts`. After a layout CSS change, check the three Settings embeds on both sides of the breakpoint and run `node scripts/mobile-overflow-audit.mjs` against a local server. Fix horizontal overflow outside intended scroll regions.

## Branches and flaky tests

- After a sibling PR squash-merges, update your branch by merging `origin/main`. Do not rebase or force-push.
- `tests/intake.test.ts` can fail under load and passes alone. Rerun it before treating it as a regression.
- `tests/server-shutdown.test.ts` ("signals the pid from server.json…") can fail on `main` too. Check `main` before blaming your change.

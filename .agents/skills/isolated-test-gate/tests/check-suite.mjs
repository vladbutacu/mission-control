import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../scripts/run.mjs", import.meta.url);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "isolated-gate-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "operator-bin");
  const runner = join(root, ".agents/skills/isolated-test-gate/scripts/run.mjs");
  mkdirSync(bin);
  mkdirSync(join(root, ".agents/skills/isolated-test-gate/scripts"), { recursive: true });
  copyFileSync(script, runner);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(bin, "npm"), `#!/bin/sh
set -eu
[ "$1" = run ]
[ "$HARNESS_ROOT" != /operator-harness ]
[ -x "$(command -v node)" ]
[ -x "$(command -v git)" ]
"$SHELL" -lc 'command -v /bin/echo >/dev/null && ! command -v codex >/dev/null'
printf 'ran %s\\n' "$2"
if [ "$2" = test:integration ]; then exit 7; fi
`, { mode: 0o700 });

  return {
    root,
    codex: join(bin, "codex"),
    run: (...args) => spawnSync(process.execPath, [runner, ...args], {
      cwd: bin,
      env: { ...process.env, PATH: bin, HARNESS_ROOT: "/operator-harness" },
      encoding: "utf8",
      timeout: 10_000
    })
  };
}

test("isolates npm and login shell discovery from the caller's installed agents", (t) => {
  const result = fixture(t).run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ran check/);
});

test("supports the integration gate and propagates npm's failure status", (t) => {
  const result = fixture(t).run("integration");
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /ran test:integration/);
});

test("rejects unknown gate names before running npm", (t) => {
  const result = fixture(t).run("deploy");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /check\|integration/);
  assert.doesNotMatch(result.stdout, /ran /);
});

test("blocks a provider CLI that npm would expose from the repository", (t) => {
  const app = fixture(t);
  const localBin = join(app.root, "node_modules/.bin");
  mkdirSync(localBin, { recursive: true });
  copyFileSync(app.codex, join(localBin, "codex"));
  const result = app.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Agent CLI remains visible: codex/);
  assert.doesNotMatch(result.stdout, /ran /);
});

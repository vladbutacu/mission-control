import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, symlinkSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  mkdirSync(join(root, "tests"));
  for (const name of ["a", "b"]) writeFileSync(join(root, "tests", name + ".test.ts"), "");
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
    npm: join(bin, "npm"),
    codex: join(bin, "codex"),
    run: (...args) => spawnSync(process.execPath, [runner, ...args], {
      cwd: bin,
      env: { HOME: root, GH_TOKEN: "private", BASH_ENV: "/dev/null", npm_config_userconfig: "/operator", PATH: bin, HARNESS_ROOT: "/operator-harness" },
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
  assert.match(failureLog(t, result), /ran test:integration[\s\S]*exit status: 7/);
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

function failureLog(t, result) {
  const path = result.stderr.match(/Failure log: (.+)/)?.[1];
  assert.match(path ?? "", /^\/tmp\/mission-control-gate-log-\w+\/output.log$/, result.stderr);
  t.after(() => rmSync(join(path, ".."), { recursive: true, force: true }));
  assert.equal(statSync(path).mode & 0o077, 0);
  return readFileSync(path, "utf8");
}

test("forwards focus arguments and isolates home, temp and ambient variables", (t) => {
  const app = fixture(t);
  writeFileSync(app.npm, `#!/bin/sh
set -e
[ -d "$HOME" ] && [ -d "$TMPDIR" ] && [ -d "$HARNESS_ROOT" ] || exit 3
[ -z "$GH_TOKEN$BASH_ENV$npm_config_userconfig" ]
[ "$CI:$npm_config_offline:$npm_config_update_notifier" = "1:true:false" ]
echo '{"numPassedTests":1}' > "$TMPDIR/vitest.json"
printf '%s\\n' "$HOME" "$TMPDIR" "$HARNESS_ROOT" "$@"
`);
  const result = app.run("focus", "tests/a.test.ts", "tests/b.test.ts", "-t", "a | b");
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.deepEqual(lines.slice(3, -3), ["run", "test", "--", "tests/a.test.ts", "tests/b.test.ts", "-t", "a | b"]);
  for (const path of lines.slice(0, 3)) assert.equal(existsSync(path), false);
});

test("rejects unsafe focus inputs before launching npm", (t) => {
  const app = fixture(t);
  symlinkSync(app.npm, join(app.root, "tests/link.test.ts"));
  const file = "tests/a.test.ts";
  for (const args of [[], ["tests/missing.test.ts"], ["tests/link.test.ts"], ["tests/../" + file],
    [file, "--config"], [file, "-t"], [file, "-t", "--watch"], [file, "-t", ""]]) {
    const result = app.run("focus", ...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});

test("fails on ignored descendant security attempts without recording arguments", (t) => {
  const app = fixture(t);
  writeFileSync(app.npm, `#!/bin/sh
case "$(command -v security)" in */mission-control-isolated-gate-*/bin/security) ;; *) exit 9 ;; esac
/bin/sh -c 'security synthetic-argument' || :
echo continued >&2
`);
  const result = app.run();
  assert.equal(result.status, 1, result.stderr);
  const log = failureLog(t, result);
  assert.match(log, /continued/);
  assert.match(log, /security/);
  assert.doesNotMatch(log + result.stderr + result.stdout, /synthetic-argument/);
});

test("focus requires a test to run, even when Vitest skips all names", (t) => {
  const app = fixture(t);
  symlinkSync(new URL("../../../../node_modules/vitest/vitest.mjs", import.meta.url), join(app.root, "vitest.mjs"));
  writeFileSync(app.npm, `#!/bin/sh
shift 3
exec node vitest.mjs run --globals "$@"
`);
  for (const file of ["tests/a.test.ts", "tests/b.test.tsx"]) {
    writeFileSync(join(app.root, file), 'test("example", () => {});');
    const result = app.run("focus", file, "-t", "missing");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(failureLog(t, result), /No focused tests ran/);
    const success = app.run("focus", file, "-t", "example");
    assert.equal(success.status, 0, success.stdout + success.stderr);
  }
});

test("runs units alone and accepts only valid integration shards", t => {
  const app = fixture(t);
  writeFileSync(app.npm, '#!/bin/sh\nprintf "%s " "$@"\n');
  assert.equal(app.run("unit").stdout, "run test ");
  assert.equal(app.run("integration", "2/4").stdout, "run test:integration -- --shard=2/4 ");
  for (const invalid of ["0/4", "5/4", "--config", "1/0"]) {
    assert.equal(app.run("integration", invalid).status, 2);
  }
});

test("selects related tests from existing source files only", t => {
  const app = fixture(t);
  mkdirSync(join(app.root, "src"));
  writeFileSync(join(app.root, "src/example.ts"), "");
  writeFileSync(app.npm, `#!/bin/sh
echo '{"numPassedTests":1}' > "$TMPDIR/vitest.json"
printf "%s " "$@"`);
  assert.match(app.run("related", "src/example.ts").stdout, /^run test:related -- src\/example.ts /);
  for (const arg of ["--watch", "src/../src/example.ts", "src/missing.ts", "tests/a.test.ts"]) {
    assert.equal(app.run("related", arg).status, 2);
  }
});

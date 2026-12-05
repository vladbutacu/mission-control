import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";
import { loadAgentConfig, saveAgentConfig } from "../../src/core/agents/config/store.ts";
import { createTask, setTaskStageAgentOverride } from "../../src/core/tasks/tasks.ts";

export async function nativeCodingTicket(directory: string) {
  const root = path.join(directory, "harness");
  const repo = path.join(directory, "calculator");
  const origin = path.join(directory, "origin.git");
  await mkdir(repo, { recursive: true });
  await ensureHarnessRepository(root);
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo });
  await git("init", "--bare", origin);
  await git("init", "-b", "main");
  await git("config", "user.name", "Mission Control fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(repo, "sum.js"), "export const sum = (a, b) => a - b;\n");
  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "calculator-fixture",
      private: true,
      type: "module",
      scripts: { test: "node --test sum.test.js" }
    })
  );
  await writeFile(
    path.join(repo, "sum.test.js"),
    'import assert from "node:assert/strict"; import { sum } from "./sum.js"; assert.equal(sum(2, 3), 5);\n'
  );
  await git("add", ".");
  await git("commit", "-m", "Seed the calculator fixture");
  await git("remote", "add", "origin", origin);
  await git("push", "origin", "main");
  await writeFile(
    path.join(root, "workflows/local-coding.yml"),
    [
      "id: local-coding",
      "name: Local coding",
      "initial: implement",
      "steps:",
      "  implement:",
      "    kind: agent_turn",
      "    agent: author",
      "    approval: required",
      "    skill: pr-driven-execution",
      "    modifies_repo: true",
      "    next: done",
      "  done:",
      "    kind: terminal",
      "    agent: none"
    ].join("\n")
  );
  const bundle = await loadAgentConfig(root);
  await saveAgentConfig(root, {
    ...bundle,
    tools: bundle.tools.map((t) => ({ ...t, enabled: t.adapter === "native" }))
  });
  const task = await createTask(root, {
    title: "Fix calculator addition",
    description:
      "Fix sum.js so adding 2 and 3 returns 5. Keep the existing test intact. Use a read-only sub-agent to check the arithmetic. Run the project checks and hand off only to the local fixture origin.",
    workflowId: "local-coding",
    source: "manual",
    repoPath: repo,
    targets: [{ raw: repo, path: repo, kind: "directory" }]
  });
  await setTaskStageAgentOverride(root, task.id, "implement", "mission-control");
  return { root, repo, origin, id: task.id };
}

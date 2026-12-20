import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { runtimeAssetBackupDir } from "../src/core/bootstrap/runtime-assets/index.ts";
import { readSkill } from "../src/core/catalog/skills-catalog.ts";
import { loadKernelText } from "../src/core/catalog/kernel.ts";

// Exact v0.23.0 fixtures. A one-byte difference must preserve an operator override.
const seeds = {
  "operating-principles.md": "# Operating Principles\n\nThe harness repository is the system of record. Generated bootstraps and indexes can always be rebuilt from it.\n\n## Core rules\n\n- One source of truth: kernel + skills + memory in this repo. Don't duplicate policy elsewhere.\n- Approved tasks may execute autonomously inside scope. Stop for: durable harness changes, destructive operations, credential changes, external publication, or unclear scope expansion.\n- Never apply rule, skill, or hook changes silently. Use proposal tickets (`propose_rule`, `propose_skill`, `propose_hook`). Personal memory writes locally via `gbrain_propose` (gitignored, no task/worktree).\n- Every change should be small enough to reason about; prefer iteration over a single big push.\n- Don't store secrets in this harness. Use existing CLIs, keychains, or env var names.\n",
  "autonomy-policy.md": "# Autonomy Policy\n\nTasks move queued \u2192 approved before any agent runs. Approved tasks may execute end-to-end inside scope.\n\n## Autonomy jobs\n\nBackground jobs may:\n- Refresh generated state (memory index, quality grades).\n- Draft proposals (`propose_rule`, `propose_skill`, `propose_hook`, `gbrain_propose`).\n- Append items to the tech-debt ledger (`tech_debt_capture`) for `tech-debt-sweep` to queue as synthetic tasks.\n- Queue synthetic tasks for domains below grade A via `quality-gate-sweep`.\n\nBackground jobs must not:\n- Apply durable harness changes silently.\n- Publish externally.\n- Modify credentials.\n- Execute destructive operations on resources outside the harness.\n\nSynthetic tasks created by autonomy go through the same approval-and-review flow as operator-issued tasks.\n",
  "workflow-policy.md": "# Workflow Policy\n\nEvery approved task runs as one or more headless turns under this contract.\n\n## Per-turn loop\n\n1. Read the prompt: kernel, skills index, task, targets, operator notes, workspace.\n2. Search memory if prior context might apply (`gbrain_search`).\n3. Plan briefly if the change is non-trivial.\n4. Execute inside the workspace cwd. Don't touch files outside it.\n5. For repo-scoped tasks: run relevant checks, stage intended files, commit, and push the harness branch yourself before claiming completion. Fix commit hooks, lint, tests, and push failures in-band.\n6. The harness `create_merge_request` workflow step opens the PR/MR after a valid push; never run `gh`/`glab` or forge APIs to create or check them.\n7. Final message: report what you pushed, what you verified, what's open. The reviewer agent and the operator both read it.\n\n## Escalation\n\nStop and ask the operator when:\n- The task scope is unclear or appears to expand.\n- Credentials, secrets, or external publication are required.\n- A durable harness change is needed \u2014 use `propose_rule` / `propose_skill` for kernel and skills; edit `.harness/hooks.yml` directly for runtime hooks; use `gbrain_propose` for personal memory (not a task ticket).\n- A destructive operation outside the workspace is required.\n",
  "memory-policy.md": "# Memory Policy\n\nThe harness has one durable memory store: `data/memory/pages/`. Generated indexes live under `data/state/memory-index/`. The agent-callable surface is the `gbrain` MCP server.\n\n## Rules\n\n- Search memory before relying on training data when prior preferences, decisions, projects, or entities might apply.\n- `data/memory/pages/` is personal and gitignored \u2014 it never goes through task tickets, worktrees, or PRs.\n- The harness auto-captures durable wiki pages from operator corrections, explicit agent lessons, project/task context, and completed outcomes. Agents may also write memory directly with `gbrain_propose` when they articulate something new during a turn.\n- Promote a memory only when it is repeatable, generalizable, stable, and time-saving. Raw observations stay in run artifacts.\n\n## Lookup chain\n\n1. `gbrain_search(query)` \u2014 most precise, fastest.\n2. `gbrain_index_search(query)` \u2014 wider net (artifacts + proposals).\n3. External sources only when the harness has nothing relevant.\n"
};
const skills = {
  "harness-turn-loop": "---\nname: harness-turn-loop\ndescription: Map of the per-turn loop. Loads other skills on demand instead of inlining everything.\n---\n\n# Harness Turn Loop\n\nRead the ticket, operator notes and applicable kernel sections. Use the prepared working directory. Search relevant project memory through `gbrain_search`. Load the needed skill with `read_skill`.\n\n| Task situation | Skill |\n| --- | --- |\n| Repo change | `pr-driven-execution` |\n| Reviewer turn | `code-review` |\n| Durable improvement | `proposal-first` |\n| Out-of-scope follow-up | `tech-debt-capture` |\n| Failed mechanical check | `harness-checks` |\n| Readiness decision | `harness-quality` |\n| Resumed or blocked task | `debug-prior-runs` |\n| New reusable skill | `harness-skill-author` |\n| Author handoff | `operator-handoff` |\n\nExecute and verify in the worktree. The workflow owns merge-request creation. Use the designated tools for memory, follow-ups and proposed changes to harness content.\n",
  "proposal-first": "---\nname: proposal-first\ndescription: Promote durable harness knowledge through proposals.\n---\n\n# Proposal First\n\nCheck current skills, kernel rules and open tickets before proposing a recurring improvement. Include the observed problem, evidence, candidate and rationale. Label an untested benefit as a hypothesis. Keep the active skill, kernel and hooks intact until the operator reviews the proposal.\n\n| Change | Mission Control tool |\n| --- | --- |\n| Kernel rule | `propose_rule({targetPath, title, rationale, content})` |\n| Operator-owned skill | `propose_skill({name, description, body, rationale})` |\n| Hook | `propose_hook({targetPath, title, rationale, content})` |\n\nFor authorized project-local memory use `gbrain_propose({slug, title, content, type, rationale})`. It writes immediately.\n",
  "harness-memory": "---\nname: harness-memory\ndescription: Search, read, and propose durable harness memory through gbrain.\n---\n\n# Harness Memory (gbrain)\n\nUse `gbrain_search(query)` for relevant project decisions and preferences. If it misses, use `gbrain_index_search(query)` to check the wider run and proposal index. Use `gbrain_list(prefix)` to browse and `gbrain_read(slug)` for the source page.\n\nRecord durable knowledge only when authorized. `gbrain_propose` writes directly to the current project's local memory and requires a project context. Keep project source, transcripts, credentials and one-off observations out of shared lessons.\n"
};

describe("project memory defaults", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "memory-upgrade-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function install(suffix: string) {
    for (const [file, body] of Object.entries(seeds)) {
      await writeFile(path.join(root, "kernel", file), body + suffix);
    }
    for (const [id, body] of Object.entries(skills)) {
      const dir = path.join(root, "skills", id);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), body + suffix);
    }
  }

  async function expectBackup(kind: string, id: string, body: string) {
    const dir = path.join(runtimeAssetBackupDir(root), kind, id);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(await readFile(path.join(dir, files[0]!), "utf8")).toBe(body);
  }

  it("upgrades released defaults once with exact backups", async () => {
    const clean = await loadKernelText(root);
    expect(clean).not.toContain("gbrain");
    await install("");
    await ensureHarnessRepository(root);
    await ensureHarnessRepository(root);
    expect(await loadKernelText(root)).toBe(clean);
    for (const [file, body] of Object.entries(seeds)) await expectBackup("kernel", file, body);
    for (const [id, body] of Object.entries(skills)) {
      await expectBackup("skill", id, body);
      expect((await readSkill(root, id)).content).not.toContain("gbrain");
    }
  });

  it("keeps the original on backup failure and preserves a later edit on retry", async () => {
    const name = "memory-policy.md";
    const file = path.join(root, "kernel", name);
    const dir = path.join(runtimeAssetBackupDir(root), "kernel");
    await mkdir(dir, { recursive: true });
    const blocked = path.join(dir, name);
    await writeFile(blocked, "occupied");
    await writeFile(file, seeds[name]);
    await expect(ensureHarnessRepository(root)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(seeds[name]);
    await rm(blocked);
    await writeFile(file, seeds[name] + " ");
    await ensureHarnessRepository(root);
    expect(await readFile(file, "utf8")).toBe(seeds[name] + " ");
  });

  it("preserves edits when restarting a partial upgrade", async () => {
    await install(" ");
    await writeFile(path.join(root, "kernel", "memory-policy.md"), seeds["memory-policy.md"]);
    await ensureHarnessRepository(root);
    await writeFile(path.join(root, "kernel", "memory-policy.md"), seeds["memory-policy.md"] + " ");
    await ensureHarnessRepository(root);
    for (const [file, body] of Object.entries(seeds)) {
      expect(await readFile(path.join(root, "kernel", file), "utf8")).toBe(body + " ");
    }
    for (const [id, body] of Object.entries(skills)) {
      expect(await readFile(path.join(root, "skills", id, "SKILL.md"), "utf8")).toBe(body + " ");
      expect((await readSkill(root, id)).content).toBe(body + " ");
    }
  });
});

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmRoot } from "./helpers/rm-root.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { listTasks } from "../src/core/tasks/tasks.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import { startDiscoveredIssue } from "../src/connectors/issue-discovery.ts";
import { issueKey } from "../src/connectors/issue-links.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gitlab-start-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { vi.unstubAllGlobals(); await rmRoot(root); });

it("rechecks GitLab project identity and blockers before a repeatable planning-only start", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { repoPath, name: "One", repositoryUrl: "https://gitlab.com/group/one" });
  const connection = await saveConnection(root, { id: "gl", providerId: "gitlab", status: "connected",
    authMethod: "token", accountLabel: "Fixture", connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gl", { accessToken: "fixture" });
  const upstream = { provider: "gitlab" as const, connectionId: "gl", project: "73", id: "1",
    url: "https://gitlab.com/group/one/-/issues/1", labels: ["P1"] };
  await scanDiscovery(root, connection, "issues", undefined, () => issueKey(upstream), async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return [{ title: "Test", description: "Source", source: "gitlab", upstream }];
  });
  let blocked = true;
  let moved = false;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url).includes("/links?")) return Response.json(blocked ? [{
      project_id: 74, iid: 1, state: "opened", link_type: "is_blocked_by",
      web_url: "https://gitlab.com/group/two/-/issues/1"
    }] : []);
    return Response.json({ project_id: moved ? 74 : 73, iid: 1, state: "opened", title: "Test",
      web_url: upstream.url, description: "Original" });
  });
  const start = () => startDiscoveredIssue(root, "gl", issueKey(upstream), { vault });
  await expect(start()).rejects.toThrow(/block/i);
  blocked = false;
  moved = true;
  await expect(start()).rejects.toThrow(/confirm/i);
  expect(await listTasks(root)).toHaveLength(0);
  moved = false;
  const [first, second] = await Promise.all([start(), start()]);
  expect(first.id).toBe(second.id);
  expect(await listTasks(root)).toMatchObject([{ projectId: project.id, workflowRun: { currentStepId: "plan" } }]);
  expect(first.description).toContain("Original");
  expect(first.description).toContain("P1");
});

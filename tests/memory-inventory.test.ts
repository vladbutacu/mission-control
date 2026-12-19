import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { switchToLegacyLayout } from "./helpers/memory-legacy.ts";
import { TOOL_DEFS } from "../src/mcp/tool-registry.ts";
import { inventoryEngineeringMemory } from "../src/memory/inventory.ts";

let root: string;
async function seed(file: string, value: string) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, value);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "inventory-"));
  await ensureHarnessRepository(root);
  await switchToLegacyLayout(root);
  await seed("data/state/projects.json", JSON.stringify([{ id: "alpha" }, { id: "beta" }]));
  for (const id of ["alpha", "beta", "unknown"]) {
    await seed(`data/state/projects/${id}/memory/pages/team/plan.md`, id);
  }
  await seed("data/memory/pages/unassigned.md", "unassigned");
  await seed("data/state/projects/alpha/memory-index/documents.json", "[]");
  await seed("data/state/mcp-audit/sample.jsonl", "{}");
  await seed("workflows/sample.md", "installed prompt");
  await seed("data/state/agent-config.json", '{"agents":[{"id":"external"}]}');
  await seed("data/state/memory-index/documents.json", "[]");
  await seed("data/state/runtime-asset-backups/kernel/memory-policy/123.bak", "previous policy");
  await seed("data/runs/sample/opencode-mcp.json", '{"mcp":{"external":{"type":"local"}}}');
  await seed("kernel/memory-policy.md", "custom policy");
  await seed("data/runs/sample/mcp-config.json", '{"mcpServers":{"external":{"command":"fixture"}}}');
  await seed("data/runs/sample/prompt.md", "prior prompt");
  await seed("data/backups/sample.tar", "archive");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function snapshot() {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(files.filter(file => file.isFile()).map(async file => {
    const target = path.join(file.parentPath, file.name);
    return [target, await readFile(target)];
  }));
}

it("separates owners and leaves ambiguous pages and installed overrides untouched", async () => {
  const before = await snapshot();
  const report = await inventoryEngineeringMemory(root, TOOL_DEFS);
  expect(report.quarantined).toBe(2);
  expect(report.entries.filter(item => item.action === "stage").map(item => item.owner)).toEqual(["alpha", "beta"]);
  expect(report.entries.filter(item => item.action === "quarantine").map(item => item.owner)).toEqual([null, null]);
  for (const [file, action] of [
    ["data/state/mcp-audit/sample.jsonl", "preserve"],
    ["workflows/sample.md", "preserve"],
    ["data/state/agent-config.json", "review"],
    ["data/state/memory-index/documents.json", "rebuild"],
    ["data/state/runtime-asset-backups/kernel/memory-policy/123.bak", "preserve"],
    ["data/runs/sample/opencode-mcp.json", "review"],
    ["kernel/memory-policy.md", "preserve"], ["data/backups/sample.tar", "preserve"],
    ["data/runs/sample/mcp-config.json", "review"], ["data/runs/sample/prompt.md", "review"],
    ["data/state/projects/alpha/memory-index/documents.json", "rebuild"]
  ]) expect(report.entries).toContainEqual(expect.objectContaining({ file, action }));
  expect(JSON.stringify(report)).not.toContain("custom policy");
  expect(await snapshot()).toEqual(before);
});

it("blocks a missing unrelated operation and resumes against the original registry", async () => {
  const before = await snapshot();
  await expect(inventoryEngineeringMemory(root, TOOL_DEFS.filter(tool => tool.name !== "read_run")))
    .rejects.toThrow("read_run");
  expect((await inventoryEngineeringMemory(root, TOOL_DEFS)).nonMemoryTools).toHaveLength(14);
  expect(await snapshot()).toEqual(before);
});

it("refuses a linked page outside enrollment", async () => {
  await symlink(tmpdir(), path.join(root, "data/memory/pages/escape"));
  await expect(inventoryEngineeringMemory(root, TOOL_DEFS)).rejects.toThrow(/link/);
});

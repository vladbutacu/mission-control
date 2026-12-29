import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { discoverIssues } from "../src/connectors/issue-discovery.ts";
import { orderBacklog } from "../src/connectors/issue-readiness.ts";
import { projectBacklogSnapshot } from "../src/connectors/project-backlog.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";

interface Fixture { id: string; labels: string[]; blockers: string[]; integration: boolean }
let root: string | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined;
});

it("discovers all captured labels and native edges and unlocks only after the last blocker closes", async () => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/issue-readiness.json", import.meta.url), "utf8")) as Fixture[];
  const closed = new Set<string>();
  const url = (id: string) => `https://github.com/acme/demo/issues/${id}`;
  const native = (id: string) => ({ number: Number(id), state: closed.has(id) ? "closed" : "open", html_url: url(id) });
  root = await mkdtemp(join(tmpdir(), "issue-fixture-"));
  await ensureHarnessRepository(root);
  await saveConnection(root, { id: "gh", providerId: "github", status: "connected", authMethod: "token",
    connectedAt: "fixture", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const target = new URL(String(input));
    if (target.pathname === "/user/repos") {
      return Response.json([{ id: 1, full_name: "acme/demo", owner: { login: "acme" }, name: "demo" }]);
    }
    if (target.pathname === "/repos/acme/demo/issues") {
      const page = Number(target.searchParams.get("page") ?? 1);
      const slice = page === 1 ? fixture.slice(0, 20) : fixture.slice(20);
      return Response.json(slice.map(item => ({ number: Number(item.id), title: "Issue " + item.id,
        state: "open", html_url: url(item.id), labels: item.labels.map(name => ({ name })),
        updated_at: "2026-12-29T00:00:00Z",
        body: item.integration ? "## Integrate after\n\n- #125 verifies delivery." : ""
      })), { headers: { "x-total": "31", "x-total-pages": "2", "x-per-page": "20",
        "x-page": String(page), "x-next-page": page === 1 ? "2" : "" } });
    }
    const parts = target.pathname.split("/");
    if (parts[1] === "repos" && parts[2] === "acme" && parts[3] === "demo" &&
        parts[4] === "issues" && parts[6] === "dependencies") {
      const item = fixture.find(row => row.id === parts[5]);
      if (!item) throw Error("Unexpected issue");
      const ids = parts[7] === "blocked_by" ? item.blockers
        : fixture.filter(other => other.blockers.includes(item.id)).map(other => other.id);
      return Response.json(ids.map(native));
    }
    throw Error("Unexpected provider request");
  });
  const discover = async () => {
    const result = await discoverIssues(root!, "gh", { vault, detailed: true, refreshDependencies: true });
    expect(result.coverage?.complete).toBe(true);
    return (await projectBacklogSnapshot(root!)).rows;
  };
  const rows = await discover();
  expect(rows.map(row => ({ id: row.number, labels: row.labels, blockers: row.blockers.map(b => b.id) })))
    .toEqual(fixture.map(({ id, labels, blockers }) => ({ id, labels, blockers })));
  expect(rows).toHaveLength(31);
  expect(rows.reduce((count, row) => count + row.blockers.length, 0)).toBe(16);
  expect(rows.filter(row => row.readiness === "blocked")).toHaveLength(13);
  expect(rows.filter(row => row.readiness === "ready")).toHaveLength(18);
  expect(rows.find(row => row.number === "134")).toMatchObject({
    readiness: "ready", integrationNotes: ["- #125 verifies delivery."]
  });
  const ordered = orderBacklog(rows).map(row => row.number);
  expect(ordered.indexOf("124")).toBeLessThan(ordered.indexOf("125"));
  expect(ordered.indexOf("124")).toBeLessThan(ordered.indexOf("126"));
  for (const id of ["136", "135", "133"]) {
    closed.add(id);
    const refreshed = await discover();
    expect(refreshed.find(row => row.number === "137")?.readiness).toBe(closed.size === 3 ? "ready" : "blocked");
  }
});

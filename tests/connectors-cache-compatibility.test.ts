import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readJsonFile, writeJsonFile } from "../src/core/infra/fs.ts";
import type { ConnectorConnection } from "../src/core/types.ts";
import { cachedDiscovery, scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import { identityFor } from "../src/connectors/enrollment.ts";
import { saveConnection } from "../src/connectors/store.ts";

let root: string;
const connection: ConnectorConnection = {
  id: "account", providerId: "github", authMethod: "token", status: "connected",
  connectedAt: "2026-01-01", config: { projectIds: ["project"], github: { owner: "org", repo: "repo" } },
  identity: identityFor("github", 42, 1)
};
const path = `data/state/discovered-issues/${createHash("sha256").update(connection.id).digest("hex")}.json`;
function oldScope(row: ConnectorConnection) {
  const { github, gitlab, clickup } = row.config;
  return JSON.stringify([row.id, row.identity, row.providerId, row.connectedAt, row.config.projectIds,
    github?.owner, github?.repo, gitlab?.projectId, clickup?.teamId, clickup?.listId,
    clickup?.subscribedListIds, clickup?.listProjectBindings]);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "discovery-cache-"));
  await ensureHarnessRepository(root);
  await saveConnection(root, connection);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("preserves verified caches across upgrade and placement changes without crossing accounts", async () => {
  await writeJsonFile(root, path, { scope: oldScope(connection), checkedAt: "2026-01-02", inputs: ["issue"] });
  expect((await cachedDiscovery<string>(root, connection, "issues"))?.inputs).toEqual(["issue"]);
  const remapped = { ...connection, config: { ...connection.config, projectIds: ["other"] } };
  expect((await cachedDiscovery<string>(root, remapped, "issues"))?.inputs).toEqual(["issue"]);
  const changed = { ...connection, identity: identityFor("github", 99, 1) };
  expect(await cachedDiscovery(root, changed, "issues")).toBeNull();
  const otherSource = { ...connection, config: { ...connection.config, github: { owner: "other", repo: "repo" } } };
  expect(await cachedDiscovery(root, otherSource, "issues")).toBeNull();
});

it("retains old partial rows but rejects cursors from the capped scanner", async () => {
  await writeJsonFile(root, path, {
    scope: `partial:${oldScope(connection)}`, checkedAt: "2026-01-02", inputs: ["issue"],
    coverage: { complete: false, issueLimit: false, reason: "limit", nextPage: 2, continuation: "old" },
    progress: { keys: ["repo"], count: 1, started: "2026-01-02" }
  });
  const cached = await cachedDiscovery<string>(root, connection, "issues");
  expect(cached?.inputs).toEqual(["issue"]);
  expect(cached?.coverage).toMatchObject({ complete: false, continuation: null });
  const fetchSlice = vi.fn(async () => []);
  await expect(scanDiscovery(root, connection, "issues", "old", value => value, fetchSlice)).rejects.toThrow("Discovery changed");
  expect(fetchSlice).not.toHaveBeenCalled();
});

it("does not return a cache through a previously connected account after disconnect", async () => {
  await writeJsonFile(root, path, { scope: oldScope(connection), checkedAt: "2026-01-02", inputs: ["issue"] });
  await saveConnection(root, { ...connection, status: "disconnected" }, "connector_configured");
  expect(await cachedDiscovery(root, connection, "issues")).toBeNull();
});

it("reads cached discovery without draining the connector history outbox", async () => {
  await writeJsonFile(root, path, { scope: oldScope(connection), checkedAt: "2026-01-02", inputs: ["issue"] });
  const outboxPath = "data/state/connector-history-outbox.json";
  const outbox = { version: 1, events: [{ expectedConnectionsHash: "unmatched", event: { action: "pending" } }] };
  await writeJsonFile(root, outboxPath, outbox);
  expect((await cachedDiscovery<string>(root, connection, "issues"))?.inputs).toEqual(["issue"]);
  expect(await readJsonFile(root, outboxPath, null)).toEqual(outbox);
});

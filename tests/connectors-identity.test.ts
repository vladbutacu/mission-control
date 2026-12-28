import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask, getTask } from "../src/core/tasks/tasks.ts";
import { reconcileLinkedIssues } from "../src/connectors/issue-closure.ts";
import { vi } from "vitest";
import { getConnection, listConnections, originalConnectionId, resolveConnection, saveConnection } from "../src/connectors/store.ts";
import {
  connectWithGhCli, connectWithToken, disconnectConnector, getConnectorAccessToken, listConnectorResources, patchConnectorConfig
} from "../src/connectors/connections.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";

vi.mock("../src/connectors/auth/gh-cli.ts", () => ({
  getGhToken: async () => "synthetic-cli", isGhAuthenticated: async () => false
}));

describe("engineering enrollment", () => {
  let root: string;
  let vault: MemoryConnectorVault;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "enrollment-"));
    await ensureHarnessRepository(root);
    vault = new MemoryConnectorVault();
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  function account(id: number, login = "same") {
    return { vault, fetchImpl: async () => Response.json({ id, login }) };
  }

  it("keeps identically named accounts distinct", async () => {
    const a = await connectWithToken(root, "github", "fixture-a", account(1));
    const b = await connectWithToken(root, "github", "fixture-b", { ...account(2), enroll: true });
    expect(b.id).not.toBe(a.id);
  });

  it("renames by immutable subject, preserves grants and rejects swaps, duplicates and ambiguous intent", async () => {
    const a = await connectWithToken(root, "github", "fixture-a", account(1));
    await patchConnectorConfig(root, a.id, { github: { owner: "owner" } });
    const add = { ...account(2), enroll: true };
    const b = await connectWithToken(root, "github", "fixture-b", add);
    await expect(connectWithToken(root, "github", "fixture-b", add)).rejects.toThrow("already enrolled");
    await expect(connectWithToken(root, "github", "fixture-b", { ...add, connectionId: a.id })).rejects.toThrow();
    await expect(connectWithToken(root, "github", "fixture-a", account(1))).rejects.toThrow("Explicit");
    await expect(connectWithToken(root, "github", "fixture-b", {
      ...account(2), connectionId: a.id
    })).rejects.toThrow("different account");
    const updated = await connectWithToken(root, "github", "new", { ...account(1, "new-label"), connectionId: a.id });
    expect(updated).toMatchObject({
      id: a.id, accountLabel: "new-label", config: { github: { owner: "owner" } },
      identity: { domain: "engineering", issuer: "https://api.github.com", subject: "1", generation: 2 }
    });
    expect(await getConnection(root, b.id)).toEqual(b);
    expect(await resolveConnection(root, "gitlab", b.id)).toBeNull();
    expect(await originalConnectionId(root, "github")).toBe(a.id);
  });

  it("stops provider-only and old file readers after a revoke and re-enrollment", async () => {
    const a = await connectWithToken(root, "github", "fixture-a", account(1));
    const b = await connectWithToken(root, "github", "fixture-b", { ...account(2), enroll: true });
    const readLegacy = async () => JSON.parse(await readFile(path.join(root, "data/state/connectors.json"), "utf8"))
      .connections.find((row: { providerId: string }) => row.providerId === "github");
    await expect(readLegacy()).rejects.toThrow(TypeError);
    await disconnectConnector(root, a.id, { vault });
    expect(await resolveConnection(root, "github")).toBeNull();
    expect(await resolveConnection(root, "github", a.id)).toBeNull();
    expect(await originalConnectionId(root, "github")).toBeNull();
    expect(await getConnectorAccessToken(b.id, { root, vault })).toBe("fixture-b");
    await disconnectConnector(root, b.id, { vault });
    const replacement = await connectWithToken(root, "github", "new", { ...account(1), enroll: true });
    expect(replacement.id).not.toBe(a.id);
    expect(await resolveConnection(root, "github")).toBeNull();
    await expect(readLegacy()).rejects.toThrow(TypeError);
    await expect(saveConnection(root, a)).rejects.toThrow("revoked");
  });

  it("verifies the selected legacy CLI owner before resuming linked issues", async () => {
    const legacy = await saveConnection(root, { providerId: "github", status: "connected", id: "old-cli",
      accountLabel: "Same", authMethod: "gh_cli", connectedAt: new Date().toISOString(), config: { projectIds: ["p"] } });
    const task = await createTask(root, { source: "github", description: "Test", title: "Test" });
    await updateTask(root, task.id, current => ({ ...current, upstream: {
      provider: "github", project: "owner/repo", id: "17", connectionId: legacy.id, url: "https://github.com/owner/repo/issues/17"
    } }));
    const target = { connectionId: legacy.id, ...account(1) };
    await expect(connectWithGhCli(root, target)).rejects.toThrow();
    await expect(connectWithGhCli(root, { ...target, verifySubject: "2" })).rejects.toThrow();
    await expect(connectWithGhCli(root, { ...target, ...account(1, "other"), verifySubject: "1" })).rejects.toThrow();
    const upgraded = await connectWithGhCli(root, { ...target, verifySubject: "1" });
    expect(upgraded).toMatchObject({ id: legacy.id, config: legacy.config, identity: { subject: "1" } });
    const refreshed = await connectWithGhCli(root, { ...target, refreshGeneration: 1 });
    expect(refreshed).toMatchObject({ id: legacy.id, config: legacy.config, identity: { subject: "1", generation: 2 } });
    await expect(connectWithGhCli(root, { ...target, refreshGeneration: 1 })).rejects.toThrow(/changed/i);
    await expect(connectWithGhCli(root, { ...target, ...account(2), refreshGeneration: 2 })).rejects.toThrow(/different account.*gh auth switch/i);
    expect(await getConnection(root, legacy.id)).toEqual(refreshed);
    await reconcileLinkedIssues(root, { vault, fetchImpl: async url => String(url).endsWith("/user")
      ? Response.json({ id: 1, login: "same" }) : Response.json({ number: 17, state: "closed" }) });
    expect(await getTask(root, task.id)).toMatchObject({ resolution: "cancelled", upstream: { connectionId: legacy.id } });
  });

  it("does not turn a selected token connection back into CLI during a stale refresh", async () => {
    const cli = await connectWithGhCli(root, account(1));
    const target = { ...account(1), connectionId: cli.id };
    const changed = await connectWithToken(root, "github", "new-token", target);
    await expect(connectWithGhCli(root, target)).rejects.toThrow(/CLI/);
    expect(await listConnections(root)).toEqual([changed]);
    expect(await getConnectorAccessToken(cli.id, { root, vault })).toBe("new-token");
  });

  it("rechecks CLI subject on each access", async () => {
    const cli = await connectWithGhCli(root, account(1));
    expect(await getConnectorAccessToken(cli.id, { root, ...account(1, "new") })).toBe("synthetic-cli");
    expect(await getConnectorAccessToken(cli.id, { root, ...account(2) })).toBeNull();
  });

  it("checks legacy credentials before upgrade and retains a sole owner's project", async () => {
    const prior = await saveConnection(root, { providerId: "github", status: "connected", id: "legacy",
      authMethod: "token", connectedAt: new Date().toISOString(), config: { projectIds: ["p"] } });
    await vault.set(prior.id, { accessToken: "original" });
    const fetchImpl: typeof fetch = async (_, options) => {
      const old = new Headers(options?.headers).get("Authorization") === "Bearer original";
      return Response.json({ id: old ? 1 : 2, login: "same" });
    };
    await expect(connectWithToken(root, "github", "new", { fetchImpl, vault })).rejects.toThrow("different account");
    const updated = await connectWithToken(root, "github", "new", account(1));
    expect(updated).toMatchObject({ id: "legacy", config: prior.config, identity: { subject: "1" } });
    expect((await resolveConnection(root, "github"))?.id).toBe("legacy");
  });

  it("rejects ambiguous legacy owners even after removing a row", async () => {
    const connections = ["a", "b"].map(id => ({
      id, status: "connected", providerId: "github", authMethod: "token", connectedAt: "fixture", config: {}
    }));
    await writeFile(path.join(root, "data/state/connectors.json"), JSON.stringify({ connections }));
    await expect(connectWithToken(root, "github", "new", account(1))).rejects.toThrow("Explicit");
    await disconnectConnector(root, "a", { vault });
    expect(await resolveConnection(root, "github")).toBeNull();
    expect(await originalConnectionId(root, "github")).toBeNull();
  });

  it("refuses a duplicate connection ID across legacy providers before any vault read", async () => {
    const connections = ["github", "gitlab"].map(providerId => ({
      id: "duplicate", status: "connected", providerId, authMethod: "token", connectedAt: "fixture", config: {}
    }));
    await writeFile(path.join(root, "data/state/connectors.json"), JSON.stringify({ connections }));
    const read = vi.spyOn(vault, "get");
    expect(await getConnectorAccessToken("duplicate", { root, vault })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(await resolveConnection(root, "github", "duplicate")).toBeNull();
  });

  it("discards a stale resource refresh after a list unsubscribe", async () => {
    const row = await saveConnection(root, {
      id: "click", providerId: "clickup", status: "connected", authMethod: "token",
      connectedAt: "fixture", config: { clickup: { subscribedListIds: ["L"] } }
    });
    await vault.set(row.id, { accessToken: "fixture" });
    const refresh = listConnectorResources(root, row.id, {
      vault, refresh: true, fetchImpl: async () => {
        await patchConnectorConfig(root, row.id, { clickup: { subscribedListIds: [] } });
        return Response.json({ teams: [] });
      }
    });
    await expect(refresh).rejects.toThrow("Connection changed");
    expect((await getConnection(root, row.id))?.config.clickup).toEqual({ subscribedListIds: [] });
  });

  it("allows exactly one concurrent grant and rejects inactive and malformed assignments", async () => {
    const a = await connectWithToken(root, "github", "fixture-a", account(1));
    const b = await connectWithToken(root, "github", "fixture-b", { ...account(2), enroll: true });
    await writeFile(path.join(root, "data/state/projects.json"), JSON.stringify([
      { id: "p", status: "active" }, { id: "q", status: "paused" }
    ]));
    for (const projectIds of [[" "], ["missing"], ["p", "p"], ["q"]]) {
      await expect(patchConnectorConfig(root, a.id, { projectIds })).rejects.toThrow();
    }
    const results = await Promise.allSettled([a, b].map(row => patchConnectorConfig(root, row.id, { projectIds: ["p"] })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await listConnections(root)).filter(row => row.config.projectIds?.includes("p"))).toHaveLength(1);
  });

  it("rejects an unsupported provider before discovery and prevents credential echoes", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("echoed synthetic-value"); });
    await expect(connectWithToken(root, "unsupported" as "github", "synthetic-value", { vault, fetchImpl })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(connectWithToken(root, "github", "synthetic-value", { vault, fetchImpl })).rejects.toThrow("authentication failed");
    expect(JSON.stringify(await listConnections(root))).not.toContain("synthetic-value");
  });
});

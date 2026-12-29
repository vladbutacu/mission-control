import { vi } from "vitest";
import { setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
vi.mock("../src/connectors/auth/gh-cli.ts", () => ({ getGhToken: async () => "fake-cli", isGhAuthenticated: async () => false }));
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { connectWithGhCli, connectWithToken, disconnectConnector, getProviderAccessToken, patchConnectorConfig } from "../src/connectors/connections.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { listAutonomyJobs } from "../src/autonomy/jobs.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { listOperationalHistory } from "../src/core/tasks/history.ts";
import { listConnections } from "../src/connectors/store.ts";

function clickUpAccount(teams = [{ id: "1", name: "fixture" }]): typeof fetch {
  return async input => String(input).endsWith("/user") ? Response.json({ user: { id: 1 } }) : Response.json({ teams });
}

describe("connector token auth", () => {
  let root: string;
  const vault = new MemoryConnectorVault();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-connectors-token-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("stores validated personal tokens in the vault", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/api/v2/user")) return Response.json({ user: { id: 1 } });
      if (String(input).includes("api.clickup.com/api/v2/team")) {
        return new Response(JSON.stringify({ teams: [{ id: "1", name: "Workspace" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return originalFetch(input);
    };

    try {
      const connection = await connectWithToken(root, "clickup", "pk_test_token", { vault });
      expect(connection.authMethod).toBe("token");
      expect(connection.accountLabel).toBe("Workspace");
      expect((await vault.get(connection.id))?.accessToken).toBe("pk_test_token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("activates clickup-ticket-sync on connect and pauses it on disconnect", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/api/v2/user")) return Response.json({ user: { id: 1 } });
      if (String(input).includes("api.clickup.com/api/v2/team")) {
        return new Response(JSON.stringify({ teams: [{ id: "1", name: "Workspace" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return originalFetch(input);
    };

    try {
      const before = (await listAutonomyJobs(root)).find((job) => job.id === "clickup-ticket-sync");
      expect(before?.status).toBe("paused");

      const connection = await connectWithToken(root, "clickup", "pk_test_token", { vault });
      const active = (await listAutonomyJobs(root)).find((job) => job.id === "clickup-ticket-sync");
      expect(active?.status).toBe("active");

      await disconnectConnector(root, connection.id, { vault });
      const paused = (await listAutonomyJobs(root)).find((job) => job.id === "clickup-ticket-sync");
      expect(paused?.status).toBe("paused");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not activate clickup-ticket-sync when connecting GitHub", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).includes("api.github.com/user")) {
        return new Response(JSON.stringify({ id: 1, login: "octocat" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return originalFetch(input);
    };

    try {
      await connectWithToken(root, "github", "ghp_test_token", { vault });
      const job = (await listAutonomyJobs(root)).find((entry) => entry.id === "clickup-ticket-sync");
      expect(job?.status).toBe("paused");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("records only a failed transition when credential persistence fails", async () => {
    const failingVault = {
      async get() { return null; },
      async set() { throw new Error("Credential vault is unavailable."); },
      async delete() {}
    };
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ id: 1, login: "octocat" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });

    await expect(connectWithToken(root, "github", "ghp_test_token", { vault: failingVault, fetchImpl }))
      .rejects.toThrow("Credential vault is unavailable.");

    const events = (await listOperationalHistory(root, { action: "connector_connected" })).entries;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "connector_connected", outcome: "failed" });
    expect((await listConnections(root))[0]).toMatchObject({ status: "error", lastError: "Credential vault is unavailable." });
  });

  it("removes a newly stored credential when connection metadata cannot be saved", async () => {
    const stored = new Map<string, { accessToken: string }>();
    const connectorsPath = path.join(root, "data", "state", "connectors.json");
    const vault = {
      async get(id: string) { return stored.get(id) ?? null; },
      async set(id: string, value: { accessToken: string }) {
        stored.set(id, value);
        await rm(connectorsPath, { force: true });
        await mkdir(connectorsPath);
      },
      async delete(id: string) { stored.delete(id); }
    };
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ id: 1, login: "octocat" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });

    await expect(connectWithToken(root, "github", "ghp_test_token", { vault, fetchImpl })).rejects.toThrow();
    expect(stored.size).toBe(0);
  });
});

describe("token rotation", () => {
  const fetchImpl: typeof fetch = async () => Response.json({ id: 1, login: "fixture" });
  let root: string;
  let vault: MemoryConnectorVault;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "rotation-"));
    await ensureHarnessRepository(root);
    vault = new MemoryConnectorVault();
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("preserves the working connection after invalid replacements", async () => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(connectWithToken(root, "github", "second", {
        vault, fetchImpl: async () => new Response(null, { status: 401 })
      })).rejects.toThrow();
      expect(await listConnections(root)).toEqual([original]);
      expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
    }
  });

  it.each(["vault", "metadata"])("survives repeated %s failures", async (failure) => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const set = vault.set.bind(vault);
    const outbox = path.join(root, "data/state/connector-history-outbox.json");
    let staged = "";
    vault.set = async (id, value) => {
      staged = id;
      await set(id, value);
      if (failure === "vault") throw new Error("fixture write failed");
      await rm(outbox, { force: true });
      await mkdir(outbox);
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(connectWithToken(root, "github", "second", { vault, fetchImpl })).rejects.toThrow();
      if (failure === "metadata") await rm(outbox, { recursive: true });
      expect(await listConnections(root)).toEqual([original]);
      expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
      expect(await vault.get(staged)).toBeNull();
    }
  });

  it("publishes only after staging and keeps concurrent configuration", async () => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const set = vault.set.bind(vault);
    const config = { github: { owner: "fixture" } };
    vault.set = async (id, value) => {
      await set(id, value);
      expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
      await patchConnectorConfig(root, original.id, config);
    };
    const rotated = await connectWithToken(root, "github", "second", { vault, fetchImpl });
    expect(rotated).toMatchObject({ id: original.id, config, accountLabel: original.accountLabel });
    expect(await listConnections(root)).toEqual([rotated]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("second");
    expect(await vault.get(original.id)).toBeNull();
    await disconnectConnector(root, original.id, { vault });
    expect(await getProviderAccessToken(root, "github", { vault })).toBeNull();
  });

  it("honors revocation during validation", async () => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    await expect(connectWithToken(root, "github", "second", {
      vault, fetchImpl: async () => {
        await disconnectConnector(root, original.id, { vault });
        return Response.json({ id: 1, login: "fixture" });
      }
    })).rejects.toThrow();
    expect(await listConnections(root)).toEqual([]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBeNull();
  });

  it("keeps a successful enrollment when an earlier request fails late", async () => {
    await expect(connectWithToken(root, "github", "invalid", {
      vault, fetchImpl: async () => {
        await connectWithToken(root, "github", "first", { vault, fetchImpl });
        return new Response(null, { status: 401 });
      }
    })).rejects.toThrow();
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
    expect(await listConnections(root)).toHaveLength(1);
  });

  it("rejects a changed account ID and label without replacing the active token", async () => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    await expect(connectWithToken(root, "github", "other", {
      vault, fetchImpl: async () => Response.json({ id: 2, login: "different" })
    })).rejects.toThrow("different account");
    expect(await listConnections(root)).toEqual([original]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
  });

  it("reconciles early failures before first success", async () => {
    const success = await connectWithToken(root, "github", "first", {
      vault, fetchImpl: async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(connectWithToken(root, "github", "invalid", {
            vault, fetchImpl: async () => new Response(null, { status: 401 })
          })).rejects.toThrow();
        }
        expect(await listConnections(root)).toHaveLength(1);
        return Response.json({ id: 1, login: "fixture" });
      }
    });
    expect(await listConnections(root)).toEqual([success]);
  });

  it("retries retirement without rejecting a committed replacement", async () => {
    const first = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const remove = vault.delete.bind(vault);
    vault.delete = async () => { throw new Error("busy"); };
    const rotated = await connectWithToken(root, "github", "second", { vault, fetchImpl });
    expect(rotated).not.toHaveProperty("credentialId");
    expect(await listConnections(root)).toEqual([rotated]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("second");
    vault.delete = remove;
    await connectWithGhCli(root, { vault, fetchImpl });
    expect(await vault.get(first.id)).toBeNull();
    expect(await getProviderAccessToken(root, "github", { vault, fetchImpl })).toBe("fake-cli");
  });

  it("keeps a manual pause during rotation", async () => {
    const options = { vault, fetchImpl: clickUpAccount() };
    await connectWithToken(root, "clickup", "first", options);
    await setAutonomyJobStatus(root, "clickup-ticket-sync", "paused");
    await connectWithToken(root, "clickup", "second", options);
    expect((await listAutonomyJobs(root)).find(job => job.id === "clickup-ticket-sync")?.status).toBe("paused");
  });

  it("honors revocation during a CLI method change", async () => {
    const first = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    await expect(connectWithGhCli(root, { vault, fetchImpl: async () => {
      await disconnectConnector(root, first.id, { vault });
      return Response.json({ id: 1, login: "fixture" });
    } })).rejects.toThrow();
    expect(await listConnections(root)).toEqual([]);
  });

  it("keeps ClickUp paused when disconnected during staging", async () => {
    const options = { vault, fetchImpl: clickUpAccount() };
    const first = await connectWithToken(root, "clickup", "first", options);
    const set = vault.set.bind(vault);
    vault.set = async (id, value) => {
      await set(id, value);
      await disconnectConnector(root, first.id, { vault });
    };
    await expect(connectWithToken(root, "clickup", "second", options)).rejects.toThrow("changed");
    expect(await listConnections(root)).toEqual([]);
    expect((await listAutonomyJobs(root)).find(job => job.id === "clickup-ticket-sync")?.status).toBe("paused");
  });

  it("recovers an abandoned stage after metadata and cleanup both fail", async () => {
    await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const set = vault.set.bind(vault);
    const remove = vault.delete.bind(vault);
    const outbox = path.join(root, "data/state/connector-history-outbox.json");
    let abandoned = "";
    vault.set = async (id, value) => {
      abandoned = id;
      await set(id, value);
      await rm(outbox, { force: true });
      await mkdir(outbox);
    };
    vault.delete = async () => { throw new Error("cleanup unavailable"); };
    await expect(connectWithToken(root, "github", "second", { vault, fetchImpl })).rejects.toThrow(/EISDIR|directory/i);
    await rm(outbox, { recursive: true });
    vault.set = set;
    vault.delete = remove;
    expect(await vault.get(abandoned)).not.toBeNull();
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
    await connectWithToken(root, "github", "third", { vault, fetchImpl });
    expect(await vault.get(abandoned)).toBeNull();
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("third");
  });

  it.each([true, false])("recovers an interrupted stage when published=%s", async (published) => {
    const first = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const pending = published ? first.id : crypto.randomUUID();
    if (!published) await vault.set(pending, { accessToken: "abandoned" });
    await writeFile(path.join(root, "data/state/connector-stage-github.json"), JSON.stringify(pending));
    const set = vault.set.bind(vault);
    vault.set = async (id, value) => {
      expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
      if (!published) expect(await vault.get(pending)).toBeNull();
      await set(id, value);
    };
    await connectWithToken(root, "github", "second", { vault, fetchImpl });
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("second");
  });

  it("serializes concurrent staging without reclaiming the winner", async () => {
    await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const set = vault.set.bind(vault);
    let contender!: Promise<unknown>;
    let winner = "";
    vault.set = async (id, value) => {
      await set(id, value);
      if (value.accessToken !== "second") return;
      winner = id;
      await new Promise<void>((ready) => {
        contender = connectWithToken(root, "github", "third", { vault, fetchImpl: async () => {
          ready();
          return Response.json({ id: 1, login: "fixture" });
        } });
        // The contender can reject before the winning connection finishes.
        void contender.catch(() => {});
      });
    };
    await connectWithToken(root, "github", "second", { vault, fetchImpl });
    await expect(contender).rejects.toThrow("changed");
    expect(await vault.get(winner)).toEqual({ accessToken: "second" });
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("second");
  });

  it.each(["missing", "incorrect"])("rejects a %s staged value before publication", async (fault) => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    const set = vault.set.bind(vault);
    let staged = "";
    vault.set = async (id) => {
      staged = id;
      if (fault === "incorrect") await set(id, { accessToken: "different" });
    };
    await expect(connectWithToken(root, "github", "second", { vault, fetchImpl }))
      .rejects.toThrow("Could not verify the staged credential.");
    expect(await listConnections(root)).toEqual([original]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
    expect(await vault.get(staged)).toBeNull();
  });

  it("rejects a CLI switch to a different account", async () => {
    const original = await connectWithToken(root, "github", "first", { vault, fetchImpl });
    await expect(connectWithGhCli(root, {
      vault, fetchImpl: async () => Response.json({ id: 2, login: "other" })
    })).rejects.toThrow("different account");
    expect(await listConnections(root)).toEqual([original]);
    expect(await getProviderAccessToken(root, "github", { vault })).toBe("first");
  });

  it.each(["same name", "reordered", "configuration changed"])("checks ClickUp team membership on replacement: %s", async (scenario) => {
    const team = { id: "1", name: "fixture" };
    const other = { id: "2", name: "other" };
    const original = await connectWithToken(root, "clickup", "first", {
      vault, fetchImpl: clickUpAccount([team, other])
    });
    const configure = (teamId: string) => patchConnectorConfig(root, original.id, { clickup: { teamId } });
    await configure(team.id);
    const replacement = connectWithToken(root, "clickup", "second", {
      vault, fetchImpl: async (input) => {
        if (String(input).endsWith("/user")) return Response.json({ user: { id: 1 } });
        if (scenario === "configuration changed") {
          await configure(other.id);
          return Response.json({ teams: [team] });
        }
        return Response.json({ teams: scenario === "reordered" ? [other, team] : [{ ...other, name: team.name }] });
      }
    });
    if (scenario === "reordered") {
      await expect(replacement).resolves.toMatchObject({ id: original.id, accountLabel: team.name });
      expect(await getProviderAccessToken(root, "clickup", { vault })).toBe("second");
    } else {
      await expect(replacement).rejects.toThrow("different account");
      expect(await getProviderAccessToken(root, "clickup", { vault })).toBe("first");
    }
    const teamId = scenario === "configuration changed" ? other.id : team.id;
    expect(await listConnections(root)).toMatchObject([{ id: original.id, config: { clickup: { teamId } } }]);
  });
});

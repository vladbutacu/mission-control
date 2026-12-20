import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { getConnectorAccessToken } from "../src/connectors/connections.ts";
import { listConnections, saveConnection } from "../src/connectors/store.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { reconcileLinkedIssues } from "../src/connectors/issue-closure.ts";
import { pickupLinkedIssue } from "../src/connectors/issue-discovery.ts";

let root: string;
let vault: MemoryConnectorVault;
let app: ReturnType<typeof createServer>;
const actors = new Map([
  ["first", { id: 21, login: "Taylor" }],
  ["renamed", { id: 21, login: "Robin" }],
  ["second", { id: 22, login: "Taylor" }],
]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "enrollment-"));
  await ensureHarnessRepository(root);
  vault = new MemoryConnectorVault();
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input) !== "https://api.github.com/user") throw Error("Unexpected fixture request");
    const account = actors.get(new Headers(init?.headers).get("authorization")?.split(" ").at(-1) ?? "");
    return account ? Response.json(account) : new Response(null, { status: 401 });
  });
  app = createServer({ root, testMode: true, vault });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const connect = (token: string, intent: { enroll: true } | { connectionId: string } = { enroll: true }) =>
  request(app).post("/api/connectors/github/connect").send({ method: "token", token, ...intent });
const tokenFor = (id: string) => getConnectorAccessToken(id, { root, vault });

it("binds two accounts with the same label, then renames one and removes only the other", async () => {
  const { body: a } = await connect("first").expect(200);
  const scope = { github: { owner: "org", repo: "demo" } };
  await request(app).patch("/api/connectors/" + a.id).send({ config: scope }).expect(200);
  const { body: b } = await connect("second").expect(200);
  expect(b.id).not.toBe(a.id);
  expect(b.config).toEqual({});
  expect(await tokenFor(a.id)).toBe("first");
  expect(await tokenFor(b.id)).toBe("second");
  const { body: changed } = await connect("renamed", { connectionId: a.id }).expect(200);
  expect(changed).toMatchObject({ id: a.id, accountLabel: "Robin", config: scope });
  expect(changed).not.toHaveProperty("credentialId");
  expect(await tokenFor(a.id)).toBe("renamed");
  await request(app).delete("/api/connectors/" + b.id).expect(204);
  expect(await tokenFor(b.id)).toBeNull();
  expect(await tokenFor(a.id)).toBe("renamed");
  expect(await listConnections(root)).toMatchObject([{ id: a.id, config: scope }]);
});


async function seed(id: string) {
  await saveConnection(root, { id, providerId: "github", status: "connected", authMethod: "token",
    accountLabel: "Taylor", connectedAt: new Date().toISOString(), config: {} });
  await vault.set(id, { accessToken: id });
}

function linked(connectionId: string) {
  return { title: "Same issue", source: "github" as const, description: "Synthetic",
    upstream: { provider: "github" as const, id: "7", project: "org/demo",
      url: "https://github.com/org/demo/issues/7", connectionId } };
}

it("keeps local work separate even when both accounts can see the same URL", async () => {
  await seed("one");
  await seed("two");
  const original = await pickupLinkedIssue(root, linked("one"));
  const other = await pickupLinkedIssue(root, linked("two"));
  expect(other.id).not.toBe(original.id);
  expect((await pickupLinkedIssue(root, linked("two"))).id).toBe(other.id);
  expect((await pickupLinkedIssue(root, linked("one"))).id).toBe(original.id);
});

it("cancels a pending issue write when its owner disconnects during the read", async () => {
  await seed("one");
  const task = await createTask(root, linked("one"));
  await updateTask(root, task.id, current => ({ ...current, resolution: "completed" }));
  const seen: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    seen.push(init?.method ?? "GET");
    await request(app).delete("/api/connectors/one").expect(204);
    return Response.json({ number: 7, state: "open" });
  };
  expect(await reconcileLinkedIssues(root, { vault, fetchImpl })).toMatchObject({ status: "blocked" });
  expect(seen).toEqual(["GET"]);
  expect((await getTask(root, task.id))?.upstream?.closedAt).toBeUndefined();
});

it("refuses ambiguous legacy links even after just one enrollment remains", async () => {
  await seed("one");
  await seed("two");
  const input = linked("one");
  const { connectionId: _owner, ...upstream } = input.upstream;
  const task = await createTask(root, { ...input, upstream });
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ number: 7, state: "closed" }));
  for (const phase of ["before", "after"]) {
    if (phase === "after") await request(app).delete("/api/connectors/one").expect(204);
    expect(await reconcileLinkedIssues(root, { vault, fetchImpl })).toMatchObject({ status: "blocked" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await getTask(root, task.id))?.upstream?.closedAt).toBeUndefined();
  }
});

it("keeps an orphaned legacy ClickUp task away from a newly connected workspace", async () => {
  const task = await createTask(root, { source: "clickup", title: "Existing", description: "Test", upstream: {
    provider: "clickup", id: "c1", url: "https://app.clickup.com/t/c1"
  } });
  await writeFile(join(root, "data/state/clickup-sync.json"), JSON.stringify({
    listCursors: { L: "1" }, tasks: { c1: {
      harnessTaskId: task.id, clickUpTaskId: "c1", listId: "L", triggerSource: "comment"
    } }
  }));
  await saveConnection(root, { id: "replacement", providerId: "clickup", status: "connected", authMethod: "token",
    accountLabel: "Workspace", connectedAt: new Date().toISOString(), config: { clickup: { listId: "L" } } });
  await vault.set("replacement", { accessToken: "fixture" });
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "c1", status: { type: "closed" } }));
  expect(await reconcileLinkedIssues(root, { vault, fetchImpl })).toMatchObject({ status: "blocked" });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect((await getTask(root, task.id))?.upstream?.connectionId).toBeUndefined();
});

it("keeps explicit enrollment and replacement intents mutually exclusive", async () => {
  const { body: first } = await connect("first").expect(200);
  const api = "/api/connectors/github/connect";
  for (const invalid of [{ enroll: false }, { connectionId: null }, { connectionId: "" },
    { connectionId: first.id, enroll: true }, { method: "unknown" }]) {
    await request(app).post(api).send({ method: "token", token: "second", ...invalid }).expect(400);
  }
  expect(await tokenFor(first.id)).toBe("first");
  expect(await listConnections(root)).toHaveLength(1);
});

it("never assigns an unowned old ticket to a new account during enrollment or rotation", async () => {
  const input = linked("old");
  const { connectionId: _id, ...upstream } = input.upstream;
  const task = await createTask(root, { ...input, upstream });
  await updateTask(root, task.id, row => ({ ...row, resolution: "completed" }));
  const { body: account } = await connect("first").expect(200);
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
    Response.json({ number: 7, state: init?.method === "PATCH" ? "closed" : "open" }));
  for (const rotate of [false, true]) {
    if (rotate) await connect("renamed", { connectionId: account.id }).expect(200);
    expect(await reconcileLinkedIssues(root, { vault, fetchImpl })).toMatchObject({ status: "blocked" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await getTask(root, task.id))?.upstream?.connectionId).toBeUndefined();
  }
});

it("prevents a delayed account dialog from dropping a project saved elsewhere", async () => {
  const { body: account } = await connect("first").expect(200);
  const projects = ["p", "q"].map(id => ({ id, name: id, status: "active", repoPath: join(root, id) }));
  await writeFile(join(root, "data/state/projects.json"), JSON.stringify(projects));
  const assign = (projectIds: string[], expectedProjectIds: string[] | "automatic") =>
    request(app).patch("/api/connectors/" + account.id).send({ config: { projectIds }, expectedProjectIds });
  await assign(["q"], "automatic").expect(200);
  await assign(["p"], "automatic").expect(409);
  expect((await listConnections(root))[0]?.config.projectIds).toEqual(["q"]);
  await assign(["p", "q"], ["q"]).expect(200);
  await assign([], ["q"]).expect(409);
  expect((await listConnections(root))[0]?.config.projectIds).toEqual(["p", "q"]);
});

it("shows automatic project access only for the unambiguous original enrollment", async () => {
  const { body: initial } = await connect("first").expect(200);
  const automatic = async () => {
    const { body } = await request(app).get("/api/state").expect(200);
    return body.connectors.connections.filter((row: { defaultProjectAccess?: boolean }) => row.defaultProjectAccess)
      .map((row: { id: string }) => row.id);
  };
  expect(await automatic()).toEqual([initial.id]);
  const { body: other } = await connect("second").expect(200);
  expect(await automatic()).toEqual([]);
  await request(app).delete("/api/connectors/" + other.id).expect(204);
  expect(await automatic()).toEqual([]);
});

it("rejects a delayed automatic selection after a second enrollment", async () => {
  const { body: first } = await connect("first").expect(200);
  const projects = ["p", "q"].map(id => ({ id, name: id, status: "active", repoPath: join(root, id) }));
  await writeFile(join(root, "data/state/projects.json"), JSON.stringify(projects));
  expect((await listConnections(root, true))[0]?.defaultProjectAccess).toBe(true);
  await connect("second").expect(200);
  expect((await listConnections(root, true))[0]?.defaultProjectAccess).toBeUndefined();
  const url = "/api/connectors/" + first.id;
  const config = { projectIds: ["p"] };
  await request(app).patch(url).send({ config, expectedProjectIds: "automatic" }).expect(409);
  await request(app).patch(url).send({ config }).expect(409);
  expect((await listConnections(root))[0]?.config.projectIds).toBeUndefined();
  await request(app).patch(url).send({ config, expectedProjectIds: null }).expect(200);
});

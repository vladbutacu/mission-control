import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { listOperationalHistory } from "../src/core/tasks/history.ts";
import { updateHarnessSettings } from "../src/core/settings.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "connector-pages-"));
  await ensureHarnessRepository(root);
  await updateHarnessSettings(root, { projectsRoot: path.join(root, "projects") });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function fixture(provider: "github" | "gitlab", respond: (page: number, url: URL) => Response | Promise<Response>, legacy = false) {
  const vault = new MemoryConnectorVault();
  if (legacy) {
    const { saveConnection } = await import("../src/connectors/store.ts");
    await saveConnection(root, { id: "legacy", providerId: provider, authMethod: "token",
      status: "connected", config: {}, connectedAt: "2026-01-01" });
    await vault.set("legacy", { accessToken: "synthetic" });
  }
  const client = () => request(createServer({ root, testMode: true, vault }));
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/user")) return Response.json({ id: 21, login: "tester", username: "tester" });
    return respond(Number(url.searchParams.get("page")), url);
  });
  const { body } = await client().post(`/api/connectors/${provider}/connect`)
    .send({ method: "token", token: "synthetic" }).expect(200);
  return { client, base: `/api/connectors/${body.id}` };
}

function identities(items: { key: string; title: string; url: string }[]) {
  return items.map(({ key, title, url }) => ({ key, title, url }));
}

function repos(count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) => {
    const id = offset + index + 1;
    return { id, owner: { login: "test" }, name: String(id), full_name: `test/${id}`, path_with_namespace: `test/${id}` };
  });
}

it("resumes a sixth page timeout after server recreation", async () => {
  let timeout = true;
  const { client, base } = await fixture("github", page => {
    if (page === 6 && timeout) throw new DOMException("deadline", "TimeoutError");
    return Response.json(repos(page === 6 ? 1 : 100, (page - 1) * 100));
  });
  const route = `${base}/resources?coverage=1`;
  const { body } = await client().get(route).expect(200);
  expect(body.coverage).toMatchObject({ complete: false, nextPage: 6, reason: "timeout" });
  expect(body.items).toHaveLength(500);
  timeout = false;
  const retry = `${route}&continuation=${body.coverage.continuation}`;
  const resumed = await client().get(retry).expect(200);
  expect(resumed.body.coverage.complete).toBe(true);
  expect(new Set(resumed.body.items.map((row: { id: string }) => row.id)).size).toBe(501);
  await client().get(retry).expect(400);
});

describe.each(["github", "gitlab"] as const)("%s coverage", provider => {
  it.each([0, 499, 500, 501])("returns every one of %i resources", async count => {
    const { client, base } = await fixture(provider, page => {
      const offset = (page - 1) * 100;
      return Response.json(repos(Math.min(count - offset, 100), offset));
    });
    const { body } = await client().get(`${base}/resources?coverage=1`).expect(200);
    expect(body.coverage).toMatchObject({ complete: true, reason: "complete", continuation: null });
    expect(body.items.map((row: { label: string }) => row.label)).toEqual(repos(count).map(row => row.full_name));
    expect((await client().get(`${base}/resources`).expect(200)).body).toEqual(body.items);
  });

  it("retains prior issues until the resumed scan completes", async () => {
    let phase = "prior";
    const { client, base } = await fixture(provider, (page, url) => {
      if (url.pathname.endsWith("/issues")) {
        const id = Number(url.pathname.split("/").at(-2));
        const link = `https://${provider}.com/test/${id}/issues/1`;
        return Response.json([{ number: 1, iid: 1, title: "fixture", html_url: link, web_url: link }]);
      }
      if (phase === "prior") return Response.json(repos(1, 2));
      if (page === 1) return Response.json(repos(1), { headers: { "x-next-page": "2" } });
      if (phase === "failure") return new Response(null, { status: 503 });
      return Response.json(repos(1, phase === "repeat" ? 0 : 1));
    });
    const route = `${base}/import?coverage=1`;
    await client().post(`${base}/import`).expect(200);
    phase = "failure";
    const first = await client().post(route).expect(200);
    expect(first.body.coverage).toMatchObject({ complete: false, nextPage: 2, reason: "limit" });
    const { body } = await client().post(`${route}&continuation=${first.body.coverage.continuation}`).expect(200);
    expect(body.coverage).toMatchObject({ complete: false, nextPage: 2, reason: "failure" });
    expect(body.items).toHaveLength(2);
    expect((await client().get(`${base}/issues?coverage=1`).expect(200)).body).toEqual(body);
    await client().get(`${base}/issues`).expect(400);
    phase = "repeat";
    const repeated = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
    expect(repeated.body.coverage.reason).toBe("repeated");
    expect(identities(repeated.body.items)).toEqual(identities(body.items));
    expect(repeated.body.items.every((item: { fetchedThisScan: boolean }) => !item.fetchedThisScan)).toBe(true);
    phase = "finish";
    const restarted = await client().post(`${route}&continuation=${repeated.body.coverage.continuation}`).expect(200);
    const result = await client().post(`${route}&continuation=${restarted.body.coverage.continuation}`).expect(200);
    expect(result.body.coverage.complete).toBe(true);
    expect(result.body.items.map((item: { url: string }) => item.url)).toEqual([
      `https://${provider}.com/test/1/issues/1`, `https://${provider}.com/test/2/issues/1`
    ]);
  });

  it("returns all eleven issues after complete resource discovery", async () => {
    const { client, base } = await fixture(provider, (_, url) => {
      if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
      return Response.json(repos(11).map(({ id }) => ({
        number: id, iid: id, title: "fixture", html_url: `https://github.com/test/1/issues/${id}`,
        web_url: `https://gitlab.com/test/1/issues/${id}`
      })));
    });
    const { body } = await client().post(`${base}/import?coverage=1`).expect(200);
    expect(body.coverage).toEqual({
      complete: true, nextPage: null, reason: "complete", issueLimit: false, continuation: null
    });
    expect(body.items).toHaveLength(11);
    await client().post(`${base}/import`).expect(200);
  });
});

it("rejects a stale scan and retains only the newer snapshot on failure", async () => {
  let phase = "slow";
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const { client, base } = await fixture("github", async () => {
    if (phase === "slow") {
      entered();
      await waiting;
      return Response.json(repos(1));
    }
    return phase === "new" ? Response.json(repos(1, 1)) : new Response(null, { status: 503 });
  });
  const route = `${base}/resources?coverage=1`;
  const slow = client().get(route).then(response => response.status);
  await ready;
  phase = "new";
  const { body } = await client().get(route).expect(200);
  release();
  expect(await slow).toBe(400);
  phase = "failure";
  const failed = await client().get(route).expect(200);
  expect(failed.body.items).toEqual(body.items);
  expect(failed.body.coverage.complete).toBe(false);
  await client().get(`${base}/resources`).expect(400);
});

it("rejects cross-route and changed-scope continuations before fetching", async () => {
  let calls = 0;
  const { client, base } = await fixture("github", () => {
    calls++;
    return new Response(null, { status: 503 });
  });
  const { body } = await client().get(`${base}/resources?coverage=1`).expect(200);
  const query = `?coverage=1&continuation=${body.coverage.continuation}`;
  await client().post(`${base}/import${query}`).expect(400);
  await client().get(`${base}/resources?continuation=${body.coverage.continuation}`).expect(400);
  await client().patch(base).send({ config: { github: { owner: "other", repo: "x" } } }).expect(200);
  await client().get(`${base}/resources${query}`).expect(400);
  expect(calls).toBe(1);
});

it("marks a failed issue read partial and retries the same resource slice", async () => {
  let failed = false;
  const { client, base } = await fixture("github", (_, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    if (failed) return new Response(null, { status: 503 });
    return Response.json([{ number: 1, title: "fixture", html_url: "https://github.com/test/1/issues/1" }]);
  });
  const route = `${base}/import?coverage=1`;
  const prior = await client().post(route).expect(200);
  failed = true;
  const { body } = await client().post(route).expect(200);
  expect(identities(body.items)).toEqual(identities(prior.body.items));
  expect(body.coverage).toMatchObject({ complete: false, nextPage: 1, reason: "failure" });
  failed = false;
  const resumed = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
  expect(identities(resumed.body.items)).toEqual(identities(prior.body.items));
  expect(resumed.body.coverage).toEqual(prior.body.coverage);
});

it.each(["github", "gitlab"] as const)("bounds requests while advancing through %s repositories", async provider => {
  let reads = 0;
  const { client, base } = await fixture(provider, (_, url) => {
    if (url.pathname.endsWith("/issues")) {
      reads++;
      return Response.json([]);
    }
    return Response.json(repos(45));
  });
  const route = `${base}/import?coverage=1`;
  let query = "";
  for (let slice = 0; slice < 3; slice++) {
    const { body } = await client().post(route + query).expect(200);
    expect(body.items).toEqual([]);
    if (slice === 2) expect(body.coverage).toMatchObject({ complete: true, reason: "complete", continuation: null });
    else {
      expect(body.coverage).toMatchObject({ complete: false, reason: "limit", nextPage: 1 });
      query = `&continuation=${body.coverage.continuation}`;
    }
  }
  expect(reads).toBe(45);
});

it.each([10, 11, 31, 50, 51, 101, 151])("returns all %i GitHub issues with interleaved PRs", async count => {
  const { client, base } = await fixture("github", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    const all = Array.from({ length: count }, (_, i) => [
      { number: 2 * i + 1, title: `Issue ${i + 1}`, html_url: `https://github.com/test/1/issues/${2 * i + 1}` },
      { number: 2 * i + 2, title: "PR", pull_request: {}, html_url: `https://github.com/test/1/pull/${2 * i + 2}` }
    ]).flat();
    return Response.json(all.slice((page - 1) * 100, page * 100),
      page * 100 < all.length ? { headers: { "x-next-page": String(page + 1) } } : {});
  });
  const { body } = await client().post(`${base}/import?coverage=1`).expect(200);
  expect(body.coverage.complete).toBe(true);
  expect(body.items.map((row: { title: string }) => row.title)).toEqual(
    Array.from({ length: count }, (_, i) => `GitHub test/1 #${2 * i + 1}: Issue ${i + 1}`));
});

it("resumes through PR-only pages without reporting completion", async () => {
  let reads = 0;
  const { client, base } = await fixture("github", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    reads++;
    return Response.json([{ number: page, title: "PR", pull_request: {}, html_url: `https://github.com/test/1/pull/${page}` }],
      page < 22 ? { headers: { "x-next-page": String(page + 1) } } : {});
  });
  const route = `${base}/import?coverage=1`;
  const { body } = await client().post(route).expect(200);
  expect(body.coverage).toMatchObject({ complete: false, reason: "limit", nextPage: 1 });
  const resumed = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
  expect(resumed.body.coverage.complete).toBe(true);
  expect(reads).toBe(43);
});

it.each(["partial HTTP", "missing final page", "truncated total", "changed total", "range", "issue count",
  "issue pages", "issue status", "dropped last link"])("rejects incomplete pagination for %s", async variant => {
  let prior = true;
  const { client, base } = await fixture("github", (page, url) => {
    if (url.pathname.endsWith("/issues")) {
      if (prior) return Response.json([{ number: 1, title: "prior", html_url: "https://github.com/test/1/issues/1" }]);
      if (variant === "issue status") return Response.json([], { status: 206 });
      if (variant === "issue count") return Response.json([], { headers: { "x-total": "1" } });
      if (variant === "issue pages" && page === 1) return Response.json([
        { number: 1, title: "skip", pull_request: {}, html_url: "https://github.com/test/1/pull/1" }
      ], { headers: { "x-next-page": "2", "x-total-pages": "3" } });
      return Response.json([]);
    }
    if (prior || variant.startsWith("issue")) return Response.json(repos(1));
    if (variant === "partial HTTP") return Response.json([], { status: 206 });
    if (variant === "range") return Response.json([], { headers: { "content-range": "items 0-0/2" } });
    if (variant === "truncated total") return Response.json(repos(1), {
      headers: { "x-total": "2", "x-total-pages": "1", "x-page": "1", "x-per-page": "100" }
    });
    if (variant === "changed total") return Response.json(repos(1, page), {
      headers: page === 1 ? { "x-total": "3", "x-next-page": "2" } : { "x-total": "2" }
    });
    if (variant === "dropped last link" && page === 1) return Response.json(repos(1, 1), {
      headers: { link: '<?page=2>; rel="next", <?page=3>; rel="last"' }
    });
    return page === 1 ? Response.json(repos(1, 1), { headers: { "x-total-pages": "3", "x-next-page": "2" } })
      : Response.json(repos(1, 2), { headers: { "x-page": "2", "x-next-page": "" } });
  });
  const route = `${base}/import?coverage=1`;
  const previous = await client().post(route).expect(200);
  prior = false;
  let { body } = await client().post(route).expect(200);
  if (body.coverage.reason === "limit") {
    body = (await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200)).body;
  }
  expect(body.coverage.complete).toBe(false);
  expect(identities(body.items)).toEqual(identities(previous.body.items));
});

it("fences partial cache scope from old readers until a validated continuation", async () => {
  let prior = true;
  const { client, base } = await fixture("gitlab", (page, url) => {
    if (url.pathname.endsWith("/issues")) return Response.json([]);
    if (prior) return Response.json([]);
    return page === 1 ? Response.json(repos(1), { headers: {
      "x-next-page": "2", "x-total-pages": "2", "x-total": "2", "x-per-page": "1"
    } }) : Response.json(repos(1, 1));
  });
  const route = `${base}/import?coverage=1`;
  await client().post(route).expect(200);
  const dir = path.join(root, "data/state/discovered-issues");
  const [file] = await readdir(dir);
  const scope = async () => JSON.parse(await readFile(path.join(dir, file!), "utf8")).scope;
  const original = await scope();
  prior = false;
  const { body } = await client().post(route).expect(200);
  expect(body.coverage.complete).toBe(false);
  expect(await scope()).not.toBe(original);
  const resumed = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
  expect(resumed.body.coverage.complete).toBe(true);
  expect(await scope()).toBe(original);
});

it("rejects an issue response after its account scope changes", async () => {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { client, base } = await fixture("github", async (_, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    entered();
    await wait;
    return Response.json([{ number: 1, title: "old", html_url: "https://github.com/test/1/issues/1" }]);
  });
  const pending = client().post(`${base}/import?coverage=1`).then(response => response.status);
  await ready;
  await client().patch(base).send({ config: { github: { owner: "other", repo: "repo" } } }).expect(200);
  release();
  expect(await pending).toBe(400);
  const { body } = await client().get(`${base}/issues?coverage=1`).expect(200);
  expect(body.items).toEqual([]);
});

it("recognizes a legacy linked ticket without changing it during discovery", async () => {
  const { createTask, getTask } = await import("../src/core/tasks/tasks.ts");
  const url = "https://github.com/test/1/issues/1";
  const { client, base } = await fixture("github", (_, target) => {
    if (!target.pathname.endsWith("/issues")) return Response.json(repos(1));
    return Response.json([{ number: 1, title: "fixture", html_url: url }]);
  }, true);
  const task = await createTask(root, {
    title: "Legacy", description: `Imported from GitHub issue ${url}`, source: "github",
    agent: "claude", links: [{ label: "#1", url }], targets: []
  });
  const { body } = await client().post(`${base}/import?coverage=1`).expect(200);
  expect(body.items[0].taskId).toBe(task.id);
  expect(await getTask(root, task.id)).toEqual(task);
});

it("returns only the current slice for incremental imports and keeps the full cache", async () => {
  const { client, base } = await fixture("github", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    return Response.json([{ number: page, title: "Issue", html_url: `https://github.com/test/1/issues/${page}` }],
      page < 22 ? { headers: { "x-next-page": String(page + 1) } } : {});
  });
  const route = `${base}/import?coverage=1&incremental=1`;
  const { body: first } = await client().post(route).expect(200);
  expect(first.items).toHaveLength(20);
  const { body: last } = await client().post(`${route}&continuation=${first.coverage.continuation}`).expect(200);
  expect(last.coverage.complete).toBe(true);
  expect(last.total).toBe(22);
  expect(last.items.map((row: { title: string }) => row.title)).toEqual(["GitHub test/1 #21: Issue", "GitHub test/1 #22: Issue"]);
  expect((await client().get(`${base}/issues?coverage=1`).expect(200)).body.items).toHaveLength(22);
  const history = await listOperationalHistory(root, { action: "connector_imported" });
  expect(history.entries.find(event => event.outcome === "success")?.summary).toBe("Discovered 22 open tickets.");
});

it("offers a restart when GitLab pagination totals change", async () => {
  let total = 150;
  const { client, base } = await fixture("gitlab", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    if (page === 1) {
      const current = total;
      total = 151;
      return Response.json(Array.from({ length: 100 }, (_, i) => ({
        iid: i + 1, title: "Issue", web_url: `https://gitlab.com/test/1/issues/${i + 1}`
      })), { headers: { "x-total": String(current), "x-next-page": "2", "x-per-page": "100" } });
    }
    return Response.json(Array.from({ length: 51 }, (_, i) => ({
      iid: i + 101, title: "Issue", web_url: `https://gitlab.com/test/1/issues/${i + 101}`
    })), { headers: { "x-total": "151", "x-per-page": "100" } });
  });
  const route = `${base}/import?coverage=1`;
  const { body } = await client().post(route).expect(200);
  expect(body.coverage).toMatchObject({ complete: false, reason: "repeated", nextPage: 1 });
  expect(body.coverage.continuation).toBeTruthy();
  const resumed = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
  expect(resumed.body.coverage.complete).toBe(true);
  expect(resumed.body.items).toHaveLength(151);
});

it("shows a reopened issue fetched during partial discovery despite an older local closure", async () => {
  let phase = "prior";
  const issue = (id: number) => ({ number: id, title: `Issue ${id}`, html_url: `https://github.com/test/1/issues/${id}` });
  const { client, base } = await fixture("github", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
    if (phase === "prior") return Response.json([issue(1), issue(2)]);
    if (page === 1) return Response.json([issue(1)], { headers: { "x-next-page": "2" } });
    return phase === "finish" ? Response.json([issue(2)]) : new Response(null, { status: 503 });
  });
  const route = `${base}/import?coverage=1`;
  await client().post(route).expect(200);
  const dir = path.join(root, "data/state/discovered-issues");
  const [file] = await readdir(dir);
  const cachePath = path.join(dir, file!);
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  cache.checkedAt = "2026-01-01T00:00:00.000Z";
  const { writeFile } = await import("node:fs/promises");
  await writeFile(cachePath, JSON.stringify(cache));
  const { createTask } = await import("../src/core/tasks/tasks.ts");
  await createTask(root, { title: "Closed", source: "github", description: "Closed",
    upstream: { provider: "github", connectionId: base.split("/").at(-1)!, project: "test/1",
      id: "1", url: issue(1).html_url, closedAt: "2026-01-02T00:00:00.000Z" } });
  phase = "new";
  const { body } = await client().post(`${route}&incremental=1`).expect(200);
  expect(body.coverage.complete).toBe(false);
  expect(body.items.map((row: { title: string }) => row.title)).toEqual(["GitHub test/1 #1: Issue 1"]);
  phase = "finish";
  const resumed = await client().post(`${route}&incremental=1&continuation=${body.coverage.continuation}`).expect(200);
  expect(resumed.body.coverage.complete).toBe(true);
  expect((await client().get(`${base}/issues?coverage=1`).expect(200)).body.items
    .map((row: { title: string }) => row.title)).toEqual(["GitHub test/1 #1: Issue 1", "GitHub test/1 #2: Issue 2"]);
});

it("honors a closure recorded after the first page but before the next page returns", async () => {
  const { createTask } = await import("../src/core/tasks/tasks.ts");
  const url = "https://github.com/test/1/issues/1";
  const { client, base } = await fixture("github", async (page, target) => {
    if (!target.pathname.endsWith("/issues")) return Response.json(repos(1));
    if (page === 1) return Response.json([{ number: 1, title: "Closing", html_url: url }],
      { headers: { "x-next-page": "2" } });
    await createTask(root, { title: "Closed", source: "github", description: "Closed",
      upstream: { provider: "github", connectionId: base.split("/").at(-1)!, project: "test/1",
        id: "1", url, closedAt: new Date().toISOString() } });
    return new Response(null, { status: 503 });
  });
  const result = await client().post(`${base}/import?coverage=1&incremental=1`).expect(200);
  expect(result.body.coverage.complete).toBe(false);
  expect(result.body.items).toEqual([]);
  expect((await client().get("/api/projects/~unassigned/backlog").expect(200)).body.items).toEqual([]);
});

it("flags two active tickets instead of treating the issue as unlinked", async () => {
  const { createTask } = await import("../src/core/tasks/tasks.ts");
  const url = "https://github.com/test/1/issues/1";
  const { client, base } = await fixture("github", (_, target) => target.pathname.endsWith("/issues")
    ? Response.json([{ number: 1, title: "Linked", html_url: url }]) : Response.json(repos(1)));
  for (const title of ["First", "Second"]) await createTask(root, { title, source: "github", description: title,
    upstream: { provider: "github", connectionId: base.split("/").at(-1)!, project: "test/1", id: "1", url } });
  const result = await client().post(`${base}/import?coverage=1`).expect(200);
  expect(result.body.items).toMatchObject([{ ambiguousLink: true }]);
});

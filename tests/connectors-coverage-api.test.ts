import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "connector-pages-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function fixture(provider: "github" | "gitlab", respond: (page: number, url: URL) => Response | Promise<Response>) {
  const vault = new MemoryConnectorVault();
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
    expect(repeated.body.items).toEqual(body.items);
    phase = "finish";
    const result = await client().post(`${route}&continuation=${repeated.body.coverage.continuation}`).expect(200);
    expect(result.body.coverage.complete).toBe(true);
    expect(result.body.items.map((item: { url: string }) => item.url)).toEqual([
      `https://${provider}.com/test/1/issues/1`, `https://${provider}.com/test/2/issues/1`
    ]);
  });

  it("reports the issue cap separately from complete resource discovery", async () => {
    const { client, base } = await fixture(provider, (_, url) => {
      if (!url.pathname.endsWith("/issues")) return Response.json(repos(1));
      return Response.json(repos(11).map(({ id }) => ({
        number: id, iid: id, title: "fixture", html_url: `https://github.com/test/1/issues/${id}`,
        web_url: `https://gitlab.com/test/1/issues/${id}`
      })));
    });
    const { body } = await client().post(`${base}/import?coverage=1`).expect(200);
    expect(body.coverage).toEqual({
      complete: false, nextPage: null, reason: "issue-limit", issueLimit: true, continuation: null
    });
    expect(body.items).toHaveLength(10);
    await client().post(`${base}/import`).expect(400);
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
  expect(body.items).toEqual(prior.body.items);
  expect(body.coverage).toMatchObject({ complete: false, nextPage: 1, reason: "failure" });
  failed = false;
  const resumed = await client().post(`${route}&continuation=${body.coverage.continuation}`).expect(200);
  expect(resumed.body).toEqual(prior.body);
});

it.each(["github", "gitlab"] as const)("advances through 501 empty %s repositories", async provider => {
  const pages: number[] = [];
  let reads = 0;
  const { client, base } = await fixture(provider, (page, url) => {
    if (url.pathname.endsWith("/issues")) {
      reads++;
      return Response.json([]);
    }
    pages.push(page);
    return Response.json(repos(page === 6 ? 1 : 100, (page - 1) * 100));
  });
  const route = `${base}/import?coverage=1`;
  let query = "";
  for (let page = 1; page <= 6; page++) {
    const { body } = await client().post(route + query).expect(200);
    expect(body.items).toEqual([]);
    if (page === 6) {
      expect(body.coverage).toMatchObject({ complete: true, reason: "complete", continuation: null });
    } else {
      expect(body.coverage).toMatchObject({ complete: false, nextPage: page + 1, reason: "limit" });
      query = `&continuation=${body.coverage.continuation}`;
    }
  }
  expect(pages).toEqual([1, 2, 3, 4, 5, 6]);
  expect(reads).toBe(501);
});

it("keeps the total issue cap across resource slices", async () => {
  const { client, base } = await fixture("github", (page, url) => {
    if (url.pathname.endsWith("/issues")) {
      const slug = url.pathname.split("/").at(-2);
      return Response.json([{ number: 1, title: "fixture", html_url: `https://github.com/test/${slug}/issues/1` }]);
    }
    return page === 1 ? Response.json(repos(49), { headers: { "x-next-page": "2" } }) : Response.json(repos(2, 49));
  });
  const route = `${base}/import?coverage=1`;
  const prior = await client().post(route).expect(200);
  expect(prior.body.items).toHaveLength(49);
  const { body } = await client().post(`${route}&continuation=${prior.body.coverage.continuation}`).expect(200);
  expect(body.items).toHaveLength(50);
  expect(body.coverage).toMatchObject({ reason: "issue-limit", nextPage: null, continuation: null });
});

it("ends at the issue page and request caps without restarting a pull request scan", async () => {
  let reads = 0;
  const { client, base } = await fixture("github", (page, url) => {
    if (!url.pathname.endsWith("/issues")) return Response.json(repos(6));
    reads++;
    return Response.json([{ number: page, title: "PR", pull_request: {}, html_url: `https://github.com/test/1/pull/${page}` }],
      { headers: { "x-next-page": String(page + 1) } });
  });
  const { body } = await client().post(`${base}/import?coverage=1`).expect(200);
  expect(body.coverage).toMatchObject({ complete: false, reason: "issue-limit", nextPage: null, continuation: null });
  expect(reads).toBe(100);
  await client().post(`${base}/import`).expect(400);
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
  expect(body.items).toEqual(previous.body.items);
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

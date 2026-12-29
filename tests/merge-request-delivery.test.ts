import { expect, it, vi } from "vitest";
import { readDelivery } from "../src/core/merge-request/delivery.ts";

const sha = "a".repeat(40);
const time = "2026-01-02T00:00:00Z";
const target = { environment: "production", check: "smoke" };
const production = { id: 2, sha, created_at: time, environment: "production", status: "success" };
const staging = { ...production, id: 5, environment: "staging" };
it.each(["github.com", "gitlab.com"] as const)("tracks %s deployment, validation and replacement using only reads", async host => {
  const github = host === "github.com";
  let deployments = [staging, production, production];
  let outcome = "success";
  const get = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    const path = String(url);
    if (path.includes("/deployments/2/statuses") || path.includes("/deployments/4/statuses")) return Response.json([{ state: "success", created_at: time }]);
    if (path.includes("/deployments?")) return Response.json(deployments.map(d => github ? d : { ...d, environment: { name: d.environment } }));
    const check = { name: "smoke:production:2", context: "smoke:production:2", state: outcome, status: outcome, sha,
      created_at: "2026-01-03T00:00:00Z" };
    return Response.json([check]);
  });
  const read = () => readDelivery({ host, slug: "org/demo" }, sha, target, "fixture", get);
  expect(await read()).toMatchObject({ state: "validated", id: 2 });
  outcome = "failed";
  expect((await read()).state).toBe("validation failed");
  deployments = [production, { ...production, id: 4, sha: "b".repeat(40), created_at: "2026-02-01T00:00:00Z" }];
  expect((await read()).state).toBe("replaced");
  deployments = [staging];
  expect((await read()).state).toBe("unknown");
  get.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await read()).state).toBe("unavailable");
});

it.each(["github.com", "gitlab.com"] as const)("does not infer %s replacement from an unrelated or failed deployment", async host => {
  const github = host === "github.com";
  const newer = { ...production, id: 4, sha: "b".repeat(40), created_at: "2026-02-01T00:00:00Z" };
  let deployments = [newer];
  const fetchImpl = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path.includes("/deployments?")) return Response.json(deployments.map(d => github ? d : { ...d, environment: { name: d.environment } }));
    if (path.includes("/deployments/")) return Response.json([{ state: "success", created_at: time }]);
    return Response.json([]);
  });
  const read = () => readDelivery({ host, slug: "org/demo" }, sha, target, "fixture", fetchImpl);
  expect((await read()).state).toBe("unknown");
  deployments = [{ ...production, status: "failed" }, newer];
  if (github) fetchImpl.mockImplementation(async url => {
    const path = String(url);
    if (path.includes("/deployments?")) return Response.json(deployments);
    if (path.includes("/deployments/2/statuses")) return Response.json([{ state: "failure", created_at: time }]);
    if (path.includes("/deployments/4/statuses")) return Response.json([{ state: "success", created_at: newer.created_at }]);
    return Response.json([]);
  });
  expect((await read()).state).toBe("failed");
});

it("links a deployment and its matching GitHub check run without trusting unrelated links", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path.includes("/deployments?")) return Response.json([production]);
    if (path.includes("/deployments/2/statuses")) return Response.json([{ state: "success", created_at: time }]);
    if (path.includes("/check-runs")) return Response.json({ check_runs: [{
      id: 20, name: "smoke:production:2", head_sha: sha, status: "completed", conclusion: "success",
      started_at: "2026-01-03T00:00:00Z", completed_at: "2026-01-03T00:01:00Z",
      html_url: "https://github.com/org/demo/actions/runs/20?private=value#fragment"
    }] });
    return Response.json([]);
  });
  const result = await readDelivery({ host: "github.com", slug: "org/demo" }, sha, target, "fixture", fetchImpl);
  expect(result).toMatchObject({ state: "validated", url: "https://github.com/org/demo/deployments/2",
    validationUrl: "https://github.com/org/demo/actions/runs/20" });
});

it("requires a successful prior deployment before reporting replacement", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path.includes("/deployments?")) return Response.json([
      production, { ...production, id: 4, sha: "b".repeat(40), created_at: "2026-02-01T00:00:00Z" }
    ]);
    if (path.includes("/deployments/2/statuses")) return Response.json([{ state: "inactive", created_at: time }]);
    if (path.includes("/deployments/4/statuses")) return Response.json([{ state: "success", created_at: "2026-02-01T00:00:00Z" }]);
    return Response.json([]);
  });
  expect((await readDelivery({ host: "github.com", slug: "org/demo" }, sha, target, "fixture", fetchImpl)).state).toBe("unknown");
});

it("rejects external validation links and stale successful check runs", async () => {
  let runs = [{ id: 20, name: "smoke:production:2", head_sha: sha, status: "completed", conclusion: "success",
    started_at: "2026-01-03T00:00:00Z", completed_at: "2026-01-03T00:01:00Z", html_url: "https://evil.example/redirect" }];
  const fetchImpl = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path.includes("/deployments?")) return Response.json([production]);
    if (path.includes("/deployments/2/statuses")) return Response.json([{ state: "success", created_at: time }]);
    if (path.includes("/check-runs")) return Response.json({ check_runs: runs });
    return Response.json([]);
  });
  const read = () => readDelivery({ host: "github.com", slug: "org/demo" }, sha, target, "fixture", fetchImpl);
  expect((await read()).validationUrl).toBeUndefined();
  runs = [...runs, { ...runs[0]!, id: 21, status: "in_progress", conclusion: "", started_at: "2026-01-04T00:00:00Z" }];
  expect((await read()).state).toBe("deployed");
  runs[1] = { ...runs[1]!, status: "completed", conclusion: "timed_out" };
  expect((await read()).state).toBe("validation failed");
});

it("bounds deployment reads and avoids a stale green result for long histories", async () => {
  const events = Array.from({ length: 60 }, (_, i) => ({ ...production, id: i + 3, sha: "b".repeat(40) }));
  const read = vi.fn<typeof fetch>(async url => {
    if (String(url).includes("/deployments?")) return Response.json([...events, production]);
    return Response.json([{ state: String(url).includes("/2/statuses") ? "success" : "pending", created_at: time }]);
  });
  const result = await readDelivery({ host: "github.com", slug: "org/demo" }, sha, target, "fixture", read);
  expect(result.state).toBe("unavailable");
  expect(read.mock.calls.length).toBeLessThanOrEqual(12);
});

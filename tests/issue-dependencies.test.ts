import { expect, it, vi } from "vitest";
import { readIssueDependencies } from "../src/connectors/issue-dependencies.ts";

const source = { provider: "github" as const, project: "acme/demo", id: "1", url: "https://github.com/acme/demo/issues/1" };
it("reads both native directions and redacts blockers outside the selected repository", async () => {
  const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("blocked_by")
    ? Response.json([{ number: 2, state: "open", title: "Known", html_url: "https://github.com/acme/demo/issues/2" },
      { number: 9, state: "open", title: "Private", html_url: "https://github.com/other/private/issues/9" },
      { number: 3, state: "closed", title: "Done", html_url: "https://github.com/acme/demo/issues/3" }])
    : Response.json([{ number: 4, state: "open", title: "Next", html_url: "https://github.com/acme/demo/issues/4" }]));
  const result = await readIssueDependencies(source, "secret", fetcher as typeof fetch);
  expect(result).toEqual({ complete: true, blockers: [
    { id: "2", state: "open", title: "Known", url: "https://github.com/acme/demo/issues/2" },
    { id: "", state: "inaccessible" },
    { id: "3", state: "closed", title: "Done", url: "https://github.com/acme/demo/issues/3" }
  ], blocking: [{ id: "4", state: "open", title: "Next", url: "https://github.com/acme/demo/issues/4" }] });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result)).not.toContain("Private");
});
it("marks failed and truncated reads incomplete without hiding the issue", async () => {
  const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("blocked_by")
    ? new Response("", { status: 403 }) : Response.json([]));
  expect(await readIssueDependencies(source, "secret", fetcher as typeof fetch))
    .toMatchObject({ complete: false, blockers: [] });
});

it("checks ClickUp dependencies only within subscribed lists", async () => {
  const clickup = { provider: "clickup" as const, id: "a1", url: "https://app.clickup.com/t/a1" };
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const id = String(url).split("/").at(-1);
    if (id === "a1") return Response.json({ id, dependencies: [
      { task_id: "a1", depends_on: "b2" }, { task_id: "c3", depends_on: "a1" }
    ] });
    if (id === "b2") return Response.json({ id, name: "Block", list: { id: "22" }, status: { type: "open" }, url: "https://app.clickup.com/t/b2" });
    return Response.json({ id, name: "Private", list: { id: "99" }, status: { type: "open" }, url: "https://app.clickup.com/t/c3" });
  });
  const moved = async () => Response.json({ id: "a1", list: { id: "33" }, dependencies: [] });
  const stale = await readIssueDependencies({ ...clickup, listId: "22" }, "secret", moved, undefined, ["22", "33"]);
  expect(stale.complete).toBe(false);
  const result = await readIssueDependencies(clickup, "secret", fetcher as typeof fetch, undefined, ["22"]);
  expect(result).toEqual({ complete: true, blockers: [{ id: "b2", title: "Block", state: "open",
    url: "https://app.clickup.com/t/b2" }], blocking: [{ id: "", state: "inaccessible" }] });
});

it("propagates cancellation to GitLab relationship requests", async () => {
  const controller = new AbortController();
  let aborted = false;
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    aborted = init?.signal?.aborted === true;
    throw Error("cancelled");
  });
  controller.abort();
  const result = await readIssueDependencies({ provider: "gitlab", project: "acme/demo", id: "1",
    url: "https://gitlab.com/acme/demo/-/issues/1" }, "secret", fetcher as typeof fetch, controller.signal);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(aborted).toBe(true);
  expect(result.complete).toBe(false);
});

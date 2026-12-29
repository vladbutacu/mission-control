import { expect, it, vi } from "vitest";
import { clickupSignal } from "../src/connectors/clickup-automation.ts";
import type { AutomationSource } from "../src/connectors/automation-sources.ts";

const issue = { provider: "clickup" as const, id: "abc", listId: "55", connectionId: "cu", url: "https://app.clickup.com/t/abc" };
const source: AutomationSource = { provider: "clickup", connectionId: "cu", account: "42", source: "55",
  authors: ["42"], since: 1000, revision: "r", paused: false };

it("accepts only exact tags and verifiable trusted new comments", async () => {
  const state = { tags: [{ name: "MC extra" }], comments: [
    { id: "old", comment_text: "@mc old", date: "1000", user: { id: 42 } },
    { id: "untrusted", comment_text: "@mc go", date: "2000", user: { id: 99 } },
    { id: "legacy", comment_text: "@omc go", date: "2001", user: { id: 42 } }
  ] };
  const fetcher = vi.fn<typeof fetch>(async url => String(url).includes("/comment")
    ? Response.json({ comments: state.comments })
    : Response.json({ id: "abc", list: { id: "55" }, tags: state.tags }));
  expect(await clickupSignal(issue, source, "token", undefined, fetcher)).toBeUndefined();
  state.comments.push({ id: "new", comment_text: "@MC go", date: "2002", user: { id: 42 } });
  expect(await clickupSignal(issue, source, "token", undefined, fetcher)).toMatchObject({ kind: "@mc comment", id: "new" });
  state.tags = [{ name: "mc" }];
  expect(await clickupSignal(issue, source, "token", undefined, fetcher)).toMatchObject({ kind: "MC label" });
  expect(await clickupSignal(issue, source, "token", 2002, fetcher)).toBeUndefined();
});

it("reads later pages and rejects a task moved out of the selected list", async () => {
  const first = Array.from({ length: 25 }, (_, i) => ({ id: String(100-i), date: String(3000-i),
    comment_text: "ordinary", user: { id: 42 } }));
  const fetcher = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (!path.includes("/comment")) return Response.json({ id: "abc", list: { id: "55" }, tags: [] });
    return Response.json({ comments: path.includes("start=")
      ? [{ id: "old", date: "2000", comment_text: "@mc go", user: { id: 42 } }] : first });
  });
  expect(await clickupSignal(issue, source, "token", undefined, fetcher)).toMatchObject({ id: "old" });
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("start_id="))).toBe(true);
  await expect(clickupSignal(issue, source, "token", undefined, async () =>
    Response.json({ id: "abc", list: { id: "66" }, tags: [{ name: "MC" }] }))).rejects.toThrow(/list/i);
});

it("rejects edited and integration-authored comments and preserves equal timestamp ordering", async () => {
  const fetcher: typeof fetch = async url => String(url).includes("/comment") ? Response.json({ comments: [
    { id: "edited", date: "1001", date_updated: "2000", comment_text: "@mc changed", user: { id: 42 } },
    { id: "bot", date: "1002", comment_text: "@mc bot", user: { id: 42, is_bot: true } },
    { id: "integration", date: "1003", comment_text: "@mc echo", user: { id: 42 } },
    { id: "b", date: "1004", comment_text: "@mc second", user: { id: 43 } },
    { id: "a", date: "1004", comment_text: "@mc first", user: { id: 43 } }
  ] }) : Response.json({ id: "abc", list: { id: "55" }, tags: [] });
  const { clickupRequests } = await import("../src/connectors/clickup-automation.ts");
  expect(await clickupRequests(issue, { ...source, authors: ["42", "43"] }, "token", fetcher, "42"))
    .toMatchObject([{ id: "a" }, { id: "b" }]);
});

it("rejects provider-marked integration messages and Mission Control echoes", async () => {
  const fetcher: typeof fetch = async url => String(url).includes("/comment") ? Response.json({ comments: [
    { id: "app", date: "1001", comment_text: "@mc integration", user: { id: 42 }, integration_id: "app" },
    { id: "api", date: "1002", comment_text: "@mc automation", user: { id: 42 }, source: "api" },
    { id: "echo", date: "1003", comment_text: "Mission Control completed this ticket.\nMR: https://example.test/ @mc", user: { id: 42 } },
    { id: "human", date: "1004", comment_text: "@mc please", user: { id: 42 } }
  ] }) : Response.json({ id: "abc", list: { id: "55" }, tags: [] });
  const { clickupRequests } = await import("../src/connectors/clickup-automation.ts");
  expect(await clickupRequests(issue, source, "token", fetcher)).toMatchObject([{ id: "human" }]);
  expect(await clickupSignal(issue, source, "token", undefined, fetcher))
    .toMatchObject({ kind: "@mc comment", id: "human", author: "42", text: "@mc please" });
});

it("rejects a description with an integration origin even when the creator is trusted", async () => {
  const fetcher: typeof fetch = async url => String(url).includes("/comment") ? Response.json({ comments: [] }) :
    Response.json({ id: "abc", list: { id: "55" }, creator: { id: 42 }, source: "api",
      date_created: "1000", date_updated: "1000", description: "@mc plan" });
  expect(await clickupSignal(issue, source, "token", undefined, fetcher)).toBeUndefined();
});

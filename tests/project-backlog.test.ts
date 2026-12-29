import { describe, expect, it } from "vitest";
import { projectBacklogRows } from "../src/connectors/project-backlog.ts";
import type { ConnectorConnection, HarnessTask, ConnectorProviderId } from "../src/core/types.ts";
import type { ProjectRecord } from "../src/core/projects/registry.ts";

const project = (id: string, repositoryUrl?: string) => ({
  id, name: id, repoPath: `/${id}`, status: "active", repositoryUrl
}) as ProjectRecord;
const connection = (id: string, providerId: string, bindings?: Record<string, string>) => ({
  id, providerId, status: "connected", config: { clickup: { subscribedListIds: Object.keys(bindings ?? {}), listProjectBindings: bindings } }
}) as ConnectorConnection;
const entry = (provider: ConnectorProviderId, connectionId: string, url: string, listId?: string) => ({
  title: "Fix", upstream: { provider, connectionId, id: url.endsWith("/43") ? "43" : "42", url, ...(listId ? { listId } : {}) }
});

describe("project backlog", () => {
  it("uses explicit links before origins and keeps account and list identity separate", () => {
    const rows = projectBacklogRows([
      { connection: connection("gh", "github"), checkedAt: "2026-01-01", complete: true, inputs: [entry("github", "gh", "https://github.com/acme/repo/issues/42")] },
      { connection: connection("cu", "clickup", { a: "p", b: "q" }), checkedAt: "2026-01-01", complete: true, inputs: [
        entry("clickup", "cu", "https://app.clickup.com/t/42", "b"),
        entry("clickup", "cu", "https://app.clickup.com/t/43")
      ] }
    ], [project("p", "https://github.com/acme/repo"), project("q")], [] as HarnessTask[], new Map([["q", "https://github.com/acme/repo"]]));
    expect(rows.map(row => [row.connectionId, row.projectId ?? null])).toEqual([["gh", "p"], ["cu", "q"], ["cu", null]]);
  });
  it("keeps equal numbers in separate accounts and repositories and opens existing work", () => {
    const first = entry("github", "one", "https://github.com/acme/repo/issues/42");
    const second = entry("github", "two", "https://github.com/acme/other/issues/42");
    const task = { id: "local", upstream: first.upstream } as HarnessTask;
    const rows = projectBacklogRows([
      { connection: connection("one", "github"), checkedAt: "2020-01-01", complete: false, inputs: [first] },
      { connection: connection("two", "github"), checkedAt: "2020-01-01", complete: true, inputs: [second] }
    ], [project("p", "https://github.com/acme/repo"), project("q", "https://github.com/acme/other")], [task], new Map());
    expect(rows.map(row => [row.projectId, row.taskId, row.stale])).toEqual([["p", "local", true], ["q", undefined, true]]);
  });

  it("holds ambiguous origins and missing list identity in Unassigned", () => {
    const rows = projectBacklogRows([
      { connection: connection("gh", "github"), checkedAt: new Date().toISOString(), complete: true,
        inputs: [entry("github", "gh", "https://github.com/acme/repo/issues/42")] },
      { connection: connection("cu", "clickup", { a: "p" }), checkedAt: new Date().toISOString(), complete: true,
        inputs: [entry("clickup", "cu", "https://app.clickup.com/t/42")] }
    ], [project("p"), project("q")], [], new Map([
      ["p", "https://github.com/acme/repo"], ["q", "https://github.com/acme/repo"]
    ]));
    expect(rows.map(row => row.projectId)).toEqual([undefined, undefined]);
  });
  it("does not infer legacy ownership from the only cached account", () => {
    const input = entry("github", "second", "https://github.com/acme/repo/issues/42");
    const { connectionId: _owner, ...legacy } = input.upstream;
    const rows = projectBacklogRows([
      { connection: connection("second", "github"), checkedAt: new Date().toISOString(), complete: true, inputs: [input] }
    ], [project("p", "https://github.com/acme/repo")], [{ id: "legacy", upstream: legacy } as HarnessTask], new Map());
    expect(rows[0]?.taskId).toBeUndefined();
  });

  it("holds ClickUp tasks shared by lists bound to different projects", () => {
    const input = entry("clickup", "cu", "https://app.clickup.com/t/42", "a");
    const rows = projectBacklogRows([
      { connection: connection("cu", "clickup", { a: "p", b: "q" }), checkedAt: new Date().toISOString(), complete: true,
        inputs: [{ ...input, upstream: { ...input.upstream, listIds: ["a", "b"] } }] }
    ], [project("p"), project("q")], [], new Map());
    expect(rows[0]?.projectId).toBeUndefined();
  });
  it("keeps a GitLab link after a project rename using the numeric project identity", () => {
    const input = entry("gitlab", "gl", "https://gitlab.com/new/repo/-/issues/42");
    const upstream = { ...input.upstream, project: "123" };
    const task = { id: "local", upstream: { ...upstream, url: "https://gitlab.com/old/repo/-/issues/42" } } as HarnessTask;
    const rows = projectBacklogRows([
      { connection: connection("gl", "gitlab"), checkedAt: new Date().toISOString(), complete: true, inputs: [{ ...input, upstream }] }
    ], [project("p", "https://gitlab.com/new/repo")], [task], new Map());
    expect(rows[0]?.taskId).toBe("local");
  });
  it("does not link a reused GitLab URL across numeric project identities", () => {
    const input = entry("gitlab", "gl", "https://gitlab.com/group/repo/-/issues/42");
    const upstream = { ...input.upstream, project: "123" };
    const task = { id: "local", upstream: { ...upstream, project: "456" } } as HarnessTask;
    const rows = projectBacklogRows([
      { connection: connection("gl", "gitlab"), checkedAt: new Date().toISOString(), complete: true, inputs: [{ ...input, upstream }] }
    ], [project("p", "https://gitlab.com/group/repo")], [task], new Map());
    expect(rows[0]?.taskId).toBeUndefined();
  });
  it("prefers an active linked ticket over older closed history regardless of order", () => {
    const input = entry("github", "gh", "https://github.com/acme/repo/issues/42");
    const tasks = [
      { id: "active", upstream: input.upstream } as HarnessTask,
      { id: "old", upstream: { ...input.upstream, closedAt: "2026-01-01" } } as HarnessTask
    ];
    const rows = projectBacklogRows([
      { connection: connection("gh", "github"), checkedAt: new Date().toISOString(), complete: true, inputs: [input] }
    ], [project("p", "https://github.com/acme/repo")], tasks, new Map());
    expect(rows[0]?.taskId).toBe("active");
    expect(rows[0]?.ambiguousLink).toBe(false);
  });

  it("holds duplicate active links for repair", () => {
    const input = entry("github", "gh", "https://github.com/acme/repo/issues/42");
    const tasks = ["one", "two"].map(id => ({ id, upstream: input.upstream }) as HarnessTask);
    const rows = projectBacklogRows([
      { connection: connection("gh", "github"), checkedAt: new Date().toISOString(), complete: true, inputs: [input] }
    ], [project("p", "https://github.com/acme/repo")], tasks, new Map());
    expect(rows[0]?.taskId).toBeUndefined();
    expect(rows[0]?.ambiguousLink).toBe(true);
  });
});

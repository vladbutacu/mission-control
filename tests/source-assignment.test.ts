import { execFileSync } from "node:child_process";
import { rmRoot } from "./helpers/rm-root.ts";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, readStoredProjects, updateProject } from "../src/core/projects/registry.ts";
import { readStoredTasks } from "../src/core/tasks/store.ts";
import { createServer } from "../src/server/app.ts";
import { scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import { getConnection, saveConnection } from "../src/connectors/store.ts";
import { resolveIssueProject } from "../src/connectors/project-issue-binding.ts";
import type { UpstreamIssue } from "../src/core/types.ts";
import { updateHarnessSettings } from "../src/core/settings.ts";
import * as picker from "../src/core/projects/folder-picker.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "source-assignment-"));
  await ensureHarnessRepository(root);
  await updateHarnessSettings(root, { projectsRoot: root });
});
afterEach(async () => { await rmRoot(root); });
const client = () => request(createServer({ root, testMode: true }));
const counts = async () => (await client().get("/api/projects/backlog/counts").expect(200)).body;
const decide = (body: object) => client().post("/api/projects/backlog/assignment").send(body);
const repo = "https://github.com/acme/demo";
async function checkout(name: string) {
  const repoPath = join(root, name);
  await mkdir(repoPath, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  return repoPath;
}
async function seed(id = "a", size = 2, clickup = false) {
  const connection = await getConnection(root, id) ?? await saveConnection(root, { id, providerId: clickup ? "clickup" : "github",
    accountLabel: id, authMethod: "token", status: "connected", connectedAt: "test",
    config: clickup ? { clickup: { subscribedListIds: ["55"] } } : {} });
  await scanDiscovery<{title: string; upstream: UpstreamIssue}>(root, connection, "issues", undefined, row => row.upstream.id, async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: size, nextPage: null, reason: "complete" });
    return Array.from({ length: size }, (_, i) => ({ title: "Test " + i, upstream: {
      provider: connection.providerId, connectionId: id, id: String(i + 1), labels: i ? [] : ["MC"],
      ...(clickup ? { listId: "55", url: "https://app.clickup.com/t/" + (i + 1) } : { project: "acme/demo", url: repo + "/issues/" + (i + 1) })
    } }));
  });
}
it("groups once per account and defers repeat prompts without moving imported work", async () => {
  await seed(); await seed("b");
  const { groups } = await counts();
  expect(groups).toHaveLength(2);
  expect(groups[0]).toMatchObject({ count: 2, signals: 1, reason: "unmatched" });
  await decide({ action: "later", id: groups[0].id }).expect(200);
  await seed();
  expect((await counts()).groups.filter((g: {deferred: boolean}) => !g.deferred)).toHaveLength(1);
  const p = await onboardProject(root, { repoPath: await checkout("one") });
  const choice = { id: groups[0].id, projectId: p.id };
  const { body } = await decide({ ...choice, action: "preview" }).expect(200);
  expect((await counts()).unassigned).toBe(4);
  await decide({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  expect(await counts()).toMatchObject({ unassigned: 2, projects: { [p.id]: 2 } });
  expect((await resolveIssueProject(root, "github", repo + "/issues/1", "a"))?.id).toBe(p.id);
  expect((await getConnection(root, "a"))?.config.projectIds).toBeUndefined();
  expect(await readStoredTasks(root)).toEqual([]);
});
it("binds confirmation to the import set and destination and rejects inactive checkouts", async () => {
  await seed();
  const p = await onboardProject(root, { repoPath: await checkout("one") });
  const choice = { id: (await counts()).groups[0].id, projectId: p.id };
  const { body } = await decide({ ...choice, action: "preview" }).expect(200);
  await seed("a", 3);
  await decide({ ...choice, action: "confirm", revision: body.revision }).expect(400);
  const next = await decide({ ...choice, action: "preview" }).expect(200);
  await updateProject(root, p.id, { status: "paused" });
  await decide({ ...choice, action: "confirm", revision: next.body.revision }).expect(400);
  expect((await counts()).unassigned).toBe(3);
});
it("registers only a confirmed local Git root and binds its subscribed list without starting tasks", async () => {
  await seed("cu", 2, true);
  const repoPath = await checkout("new");
  const choice = { id: (await counts()).groups[0].id, repoPath, name: "Example" };
  await mkdir(join(repoPath, "sub"));
  await decide({ ...choice, repoPath: join(repoPath, "sub"), action: "preview" }).expect(400);
  const { body } = await decide({ ...choice, action: "preview" }).expect(200);
  expect(await readStoredProjects(root)).toEqual([]);
  const result = await decide({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  const projectId = result.body.projectId;
  expect(projectId).toBeTruthy();
  expect((await getConnection(root, "cu"))?.config.clickup?.listProjectBindings).toEqual({ "55": projectId });
  expect(await counts()).toMatchObject({ unassigned: 0, groups: [], projects: { [projectId]: 2 } });
  await decide({ ...choice, action: "confirm", revision: body.revision }).expect(400);
  expect(await readStoredProjects(root)).toHaveLength(1);
  expect(await readStoredTasks(root)).toEqual([]);
});

it("keeps origin-based registration separate across accounts and detects repointed checkouts", async () => {
  await seed(); await seed("b");
  const repoPath = await checkout("bound");
  execFileSync("git", ["remote", "add", "origin", repo], { cwd: repoPath });
  const choice = { id: (await counts()).groups[0].id, repoPath };
  const { body } = await decide({ ...choice, action: "preview" }).expect(200);
  await decide({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  expect((await counts()).unassigned).toBe(2);
  expect(await resolveIssueProject(root, "github", repo + "/issues/1", "b")).toBeUndefined();
  execFileSync("git", ["remote", "set-url", "origin", repo + "2"], { cwd: repoPath });
  await expect(resolveIssueProject(root, "github", repo + "/issues/1", "a")).rejects.toThrow(/changed/);
});

it("keeps an unassigned ClickUp request idle after Later", async () => {
  await seed("cu", 1, true);
  await decide({ action: "later", id: (await counts()).groups[0].id }).expect(200);
  const { runEnrolledClickUpSync: runClickUpTicketSync } = await import("./helpers/clickup-automation.ts");
  await runClickUpTicketSync(root, { token: "fixture", fetchImpl: async url =>
    Response.json(String(url).includes("/list/") ? { tasks: [{ id: "1", name: "Test", description: "@mc" }] } : { comments: [] }) });
  expect(await readStoredTasks(root)).toEqual([]);
});

it("retries binding the same checkout after registration succeeds and the connector write fails", async () => {
  const store = await import("../src/connectors/store.ts");
  await seed();
  const repoPath = await checkout("retry");
  execFileSync("git", ["remote", "add", "origin", repo], { cwd: repoPath });
  const choice = { id: (await counts()).groups[0].id, repoPath };
  const { body } = await decide({ ...choice, action: "preview" }).expect(200);
  const failure = vi.spyOn(store, "saveConnection").mockRejectedValueOnce(Error("Interrupted"));
  try {
    const created = await decide({ ...choice, action: "confirm", revision: body.revision }).expect(200);
    expect(created.body.retryBinding).toBe(true);
    expect((await counts()).groups[0].id).toBe(choice.id);
    const link = { id: choice.id, projectId: created.body.projectId };
    const again = await decide({ ...link, action: "preview" }).expect(200);
    await decide({ ...link, action: "confirm", revision: again.body.revision }).expect(200);
    expect((await counts()).unassigned).toBe(0);
    expect(await readStoredProjects(root)).toHaveLength(1);
  } finally { failure.mockRestore(); }
});

it.each(["conflict", "pause"])("holds automatic pickup after a destination %s", async mode => {
  const first = await onboardProject(root, { repoPath: await checkout("one") });
  const second = await onboardProject(root, { repoPath: await checkout("two") });
  await saveConnection(root, { id: "cu", providerId: "clickup", status: "connected", authMethod: "token",
    connectedAt: "test", config: { clickup: {
      subscribedListIds: mode === "conflict" ? ["55", "66"] : ["55"],
      listProjectBindings: { "55": first.id, "66": second.id }
    } } });
  const { runEnrolledClickUpSync: runClickUpTicketSync } = await import("./helpers/clickup-automation.ts");
  await runClickUpTicketSync(root, { token: "fixture", fetchImpl: async url => {
    if (String(url).includes("/list/")) return Response.json({ tasks: [{ id: "1", name: "Test", description: "@mc" }] });
    if (String(url).endsWith("/comment")) return Response.json({ comments: [] });
    if (mode === "pause") await updateProject(root, first.id, { status: "paused" });
    return Response.json({ id: "1", list: { id: "55" }, dependencies: [], attachments: [] });
  } });
  expect(await readStoredTasks(root)).toEqual([]);
});

it("checks scheduled ClickUp blockers again before planning", async () => {
  const project = await onboardProject(root, { repoPath: await checkout("ready") });
  await saveConnection(root, { id: "cu", providerId: "clickup", status: "connected", authMethod: "token",
    connectedAt: "test", config: { clickup: { subscribedListIds: ["55"], listProjectBindings: { "55": project.id } } } });
  const { runEnrolledClickUpSync: runClickUpTicketSync } = await import("./helpers/clickup-automation.ts");
  let status = "open";
  let listId = "55";
  const run = () => runClickUpTicketSync(root, { token: "fixture", fetchImpl: async url => {
    if (String(url).includes("/list/")) return Response.json({ tasks: [{ id: "1", name: "Test", description: "@mc" }] });
    if (String(url).endsWith("/comment")) return Response.json({ comments: [] });
    if (String(url).endsWith("/2")) return Response.json({ id: "2", list: { id: "55" },
      status: { type: status }, url: "https://app.clickup.com/t/2" });
    return Response.json({ id: "1", list: { id: listId }, dependencies: [{ task_id: "1", depends_on: "2" }] });
  } });
  await run();
  expect(await readStoredTasks(root)).toEqual([]);
  status = "closed";
  listId = "66";
  await run();
  expect(await readStoredTasks(root)).toEqual([]);
  listId = "55";
  await run();
  expect(await readStoredTasks(root)).toMatchObject([{ projectId: project.id, workflowRun: { currentStepId: "plan" } }]);
});


it("accepts an external checkout only after a native folder selection", async () => {
  await seed("cu", 1, true);
  const repoPath = await checkout("external");
  const directory = join(root, "repos");
  await mkdir(directory);
  await updateHarnessSettings(root, { projectsRoot: directory });
  const choice = { id: (await counts()).groups[0].id, repoPath, action: "preview" };
  const app = client();
  const submit = (body: object) => app.post("/api/projects/backlog/assignment").send(body);
  await submit(choice).expect(400);
  const alias = join(directory, "alias");
  await symlink(repoPath, alias, "dir");
  await submit({ ...choice, repoPath: alias }).expect(400);
  const pick = vi.spyOn(picker, "pickFolder").mockResolvedValue({ path: repoPath });
  try {
    await app.post("/api/projects/pick-folder").expect(200);
    const { body } = await submit(choice).expect(200);
    await submit({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  } finally { pick.mockRestore(); }
});

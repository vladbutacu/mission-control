import { boundList } from "./helpers/clickup-project.ts";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { runEnrolledClickUpSync as runClickUpTicketSync } from "./helpers/clickup-automation.ts";
import { disconnectConnector } from "../src/connectors/connections.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { attachmentsDir } from "../src/core/attachments/paths.ts";
import { listTasks, updateTask } from "../src/core/tasks/tasks.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import * as capture from "../src/memory/auto-capture.ts";
import { getClickUpSyncState, reconcileComment, updateClickUpSyncState } from "../src/connectors/providers/clickup-sync-state.ts";
import { saveConnection, updateConnectionConfig } from "../src/connectors/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { rmRoot } from "./helpers/rm-root.ts";

async function fixture(beforeEnroll?: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "clickup-enrollment-"));
  vi.spyOn(capture, "captureProjectContextFromTask").mockResolvedValue(null);
  onTestFinished(() => {
    vi.restoreAllMocks();
    return rmRoot(root);
  });
  await ensureHarnessRepository(root);
  await beforeEnroll?.(root);
  for (const id of ["left", "right"]) {
    await saveConnection(root, {
      id, providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: new Date().toISOString(),
      config: { clickup: await boundList(root, "shared") }
    });
  }
  return root;
}

it("keeps the cursor for the same list separate across ClickUp enrollments", async () => {
  const root = await fixture();
  await updateClickUpSyncState(root, state => ({ ...state, listCursors: { shared: "100" } }), "right");
  expect((await getClickUpSyncState(root, "left")).listCursors).toEqual({});
  expect((await getClickUpSyncState(root, "right")).listCursors).toEqual({ shared: "100" });
});

async function accounts() {
  const root = await fixture();
  const vault = new MemoryConnectorVault();
  await vault.set("left", { accessToken: "fixture-left" });
  await vault.set("right", { accessToken: "fixture-right" });
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const owner = new Headers(init?.headers).get("Authorization") === "fixture-left" ? "left" : "right";
    const path = new URL(String(input)).pathname;
    calls.push(`${owner} ${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/list/shared/task")) return Response.json({ tasks: [{
      id: "same", name: owner, markdown_description: "@mc investigate", date_updated: owner === "left" ? "100" : "200"
    }] });
    if (path.endsWith("/comment")) return Response.json({ comments: [] });
    if (path.endsWith("/task/same")) return Response.json({ id: "same", list: { id: "shared" }, dependencies: [], attachments: [{
      id: "same", title: "sample.txt", url: "https://api.clickup.com/fixture"
    }] });
    if (path === "/fixture") return new Response(owner);
    throw Error("Unexpected request");
  };
  return { root, vault, calls, fetchImpl };
}

it("isolates identical ClickUp tasks, attachments and subsequent runs after revocation", async () => {
  const { root, vault, calls, fetchImpl } = await accounts();
  const run = () => runClickUpTicketSync(root, { fetchImpl, vault });
  expect((await run()).status).toBe("completed");
  const tasks = await listTasks(root);
  expect(tasks).toHaveLength(2);
  for (const id of ["left", "right"]) {
    const task = tasks.find(t => t.title === id)!;
    expect(task.upstream?.connectionId).toBe(id);
    expect(task.attachments?.[0]?.sourceKey).toBe(`clickup:${id}:same:same`);
    expect((await getClickUpSyncState(root, id)).tasks["same"]?.harnessTaskId).toBe(task.id);
  }
  expect(await disconnectConnector(root, "left", { vault })).toBe(true);
  calls.length = 0;
  expect((await run()).summary).toContain("created 0");
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(call => call.startsWith("right "))).toBe(true);
  expect((await getClickUpSyncState(root, "left")).tasks).toEqual({});
  expect((await getClickUpSyncState(root, "right")).listCursors).toEqual({ shared: "200" });
});

it.each(["rejection", "withdrawal", "outage"] as const)("continues the second owner's sync after %s", async reason => {
  const { root, vault, fetchImpl, calls } = await accounts();
  const result = await runClickUpTicketSync(root, { vault, fetchImpl: async (input, init) => {
    if (new Headers(init?.headers).get("Authorization") === "fixture-left") {
      if (reason === "outage") return Response.json({}, { status: 503 });
      if (reason === "rejection") return Response.json({}, { status: 401 });
      await updateConnectionConfig(root, "left", { clickup: { subscribedListIds: [] } });
    }
    return fetchImpl(input, init);
  } });
  expect(result.status).toBe("blocked");
  expect(calls.filter(call => call.startsWith("left "))).toHaveLength(reason === "withdrawal" ? 1 : 0);
  expect((await listTasks(root)).map(t => t.title)).toEqual(["right"]);
  expect((await getClickUpSyncState(root, "left")).listCursors).toEqual({});
  expect((await getClickUpSyncState(root, "right")).listCursors).toEqual({ shared: "200" });
});

it("retains the first owner's old receipts and reconciles only the exact pending attempt", async () => {
  const root = await fixture();
  const state = (attempt: string) => ({
    listCursors: { shared: "12" },
    tasks: { same: { clickUpTaskId: "same", harnessTaskId: "local", listId: "shared", triggerSource: "comment" as const } },
    pendingComment: { attempt, clickUpTaskId: "same", harnessTaskId: "local", kind: "pickup" as const }
  });
  await writeJsonFile(root, "data/state/clickup-sync.json", state("earlier"));
  expect((await getClickUpSyncState(root, "right")).tasks).toEqual({});
  await updateClickUpSyncState(root, () => state("later"), "right");
  await reconcileComment(root, "earlier", "committed");
  expect((await getClickUpSyncState(root, "left")).tasks["same"]?.pickedUpCommentPosted).toBe(true);
  expect(await getClickUpSyncState(root, "right")).toEqual(state("later"));
});

it("never assigns orphaned legacy pending work to a later enrollment", async () => {
  const root = await fixture(async dir => {
    await writeJsonFile(dir, "data/state/clickup-sync.json", {
      listCursors: { shared: "99" },
      tasks: { same: { clickUpTaskId: "same", harnessTaskId: "orphan", listId: "shared", triggerSource: "comment" } },
      pendingComment: { attempt: "lost", clickUpTaskId: "same", harnessTaskId: "orphan", kind: "pickup" }
    });
  });
  await reconcileComment(root, "lost", "committed");
  for (const id of ["left", "right"]) {
    expect(await getClickUpSyncState(root, id)).toEqual({ listCursors: {}, tasks: {} });
  }
});

it.each(["left", "right", "unlinked"])("checks legacy attachment ownership for %s", async variant => {
  const { root, vault, calls, fetchImpl } = await accounts();
  const run = () => runClickUpTicketSync(root, { fetchImpl, vault });
  expect((await run()).status).toBe("completed");
  const owner = variant === "right" ? "right" : "left";
  const task = (await listTasks(root)).find(t => t.title === owner)!;
  const previous = task.attachments![0]!;
  const registry = join(attachmentsDir(root), "index.json");
  const sourceKey = "clickup:same:same";
  await writeFile(registry, (await readFile(registry, "utf8")).replace(previous.sourceKey!, sourceKey));
  await updateTask(root, task.id, current => ({
    ...current, attachments: variant === "unlinked" ? [] : [{ ...previous, sourceKey }]
  }));
  calls.length = 0;
  expect((await run()).status).toBe("completed");
  const attachments = (await listTasks(root)).find(t => t.id === task.id)!.attachments!;
  expect(attachments).toHaveLength(variant === "right" ? 2 : 1);
  expect(calls.filter(call => call.endsWith("/fixture"))).toEqual(variant === "left" ? [] : [`${owner} GET /fixture`]);
  if (variant === "left") expect(attachments[0]?.id).toBe(previous.id);
  else expect(attachments.at(-1)?.id).not.toBe(previous.id);
});

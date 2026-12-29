import type { CreateTaskInput } from "../src/core/types.ts";
import { expect, it } from "vitest";
import { listClickUpTasks } from "../src/connectors/providers/clickup-client.ts";
import type { ResourceCoverage } from "../src/connectors/providers/resource-pages.ts";

const batch = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), name: "Task" }));

it("resumes a bounded list scan and rejects repeated pages", async () => {
  let coverage: ResourceCoverage | undefined;
  let keys: string[] = [];
  let repeated = false;
  const fetchImpl: typeof fetch = async input => {
    const page = Number(new URL(String(input)).searchParams.get("page"));
    return Response.json({ tasks: page === 0 || repeated ? batch : [{ id: "101", name: "Next" }], last_page: page !== 0 });
  };
  const first = await listClickUpTasks({ token: "fixture", listId: "55", fetchImpl,
    scan: { maxPages: 1, onCoverage: value => { coverage = value; }, onResourceKeys: value => { keys = value; } } });
  expect(first).toHaveLength(100);
  expect(coverage).toMatchObject({ complete: false, nextPage: 2, reason: "limit" });
  repeated = true;
  const next = await listClickUpTasks({ token: "fixture", listId: "55", fetchImpl,
    scan: { startPage: 2, previousKeys: keys, onCoverage: value => { coverage = value; } } });
  expect(next).toEqual([]);
  expect(coverage).toMatchObject({ complete: false, reason: "repeated", nextPage: 2 });
  repeated = false;
  expect(await listClickUpTasks({ token: "fixture", listId: "55", fetchImpl,
    scan: { startPage: 2, previousKeys: keys, onCoverage: value => { coverage = value; } } })).toHaveLength(1);
  expect(coverage).toMatchObject({ complete: true, reason: "complete" });
});

it("reports rate limits and malformed pages as partial coverage", async () => {
  for (const response of [new Response("", { status: 429 }), Response.json({})]) {
    let coverage: ResourceCoverage | undefined;
    expect(await listClickUpTasks({ token: "fixture", listId: "55", fetchImpl: async () => response,
      scan: { onCoverage: value => { coverage = value; } } })).toEqual([]);
    expect(coverage).toMatchObject({ complete: false, reason: "failure", nextPage: 1 });
  }
});

it("retains each subscribed membership across resumed discovery slices", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { saveConnection } = await import("../src/connectors/store.ts");
  const { scanDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  const { importClickUpTasks } = await import("../src/connectors/providers/clickup.ts");
  const root = await mkdtemp(join(tmpdir(), "clickup-pages-"));
  try {
    await ensureHarnessRepository(root);
    const listIds = Array.from({ length: 101 }, (_, index) => String(index + 1).padStart(2, "0"));
    const connection = await saveConnection(root, { id: "cu", providerId: "clickup", status: "connected",
      authMethod: "token", connectedAt: "test", config: { clickup: { subscribedListIds: listIds } } });
    const fetchImpl: typeof fetch = async () => Response.json({
      tasks: [{ id: "same", name: "Task", list: { id: "01" }, tags: [{ name: "MC" }], priority: { priority: "high" } }],
      last_page: true
    });
    const scan = (continuation?: string) => scanDiscovery<CreateTaskInput>(root, connection, "issues", continuation,
      task => task.upstream!.id, options => importClickUpTasks({ ...options, token: "fixture", listIds, fetchImpl }));
    const first = await scan();
    expect(first.coverage).toMatchObject({ complete: false, reason: "limit" });
    let last = first;
    for (let i=0; i<6 && last.coverage?.continuation; i++) last = await scan(last.coverage.continuation);
    expect(last.coverage).toMatchObject({ complete: true });
    expect(last.inputs).toHaveLength(1);
    expect(last.inputs[0]?.upstream).toMatchObject({ listId: "01", listIds: [...listIds].sort(), labels: ["MC"], priority: "high" });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});

it("includes tasks shared with a list and retains the rate-limit error", async () => {
  const { ClickUpRateLimitError } = await import("../src/connectors/providers/clickup-client.ts");
  let listUrl = "";
  await expect(listClickUpTasks({ token:"fixture",listId:"55",fetchImpl:async input=>{
    listUrl=String(input);
    return new Response("",{status:429});
  }})).rejects.toBeInstanceOf(ClickUpRateLimitError);
  expect(new URL(listUrl).searchParams.get("include_timl")).toBe("true");
});

it("resumes a scheduled read past twenty pages before allowing pickup",async()=>{
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { scheduledList } = await import("../src/autonomy/handlers/clickup-pages.ts");
  const root=await mkdtemp(join(tmpdir(),"scheduled-cu-"));
  try {
    await ensureHarnessRepository(root);
    const options={token:"fixture",connectionId:"cu",listId:"55",assertCurrent:async()=>{},
      fetchImpl:async(input:string|Request|URL)=>{
        const page=Number(new URL(String(input)).searchParams.get("page"));
        return Response.json({tasks:batch.map(task=>({...task,id:page+"-"+task.id})),last_page:page===20});
      }};
    expect(await scheduledList(root, options, [])).toBeNull();
    const finished: Array<() => Promise<void>> = [];
    expect(await scheduledList(root, options, finished)).toHaveLength(2100);
    // A longer list still needs another interval. This one must not restart.
    const next: Array<() => Promise<void>> = [];
    expect(await scheduledList(root, options, next)).toHaveLength(2100);
    await Promise.all(next.map(clear => clear()));
    expect(await scheduledList(root, options, [])).toBeNull();
  } finally { await rm(root,{force:true,recursive:true}); }
});

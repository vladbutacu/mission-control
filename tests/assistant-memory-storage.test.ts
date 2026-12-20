import { fact, fixture, goal, scope } from "./helpers/assistant-memory-storage.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { randomBytes } from "node:crypto";
import { chmod, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";

const mac = it.runIf(process.platform === "darwin");
mac("retries a committed correction only for the same enrollment and payload", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await expect(worker.memory(fact(0, "west"))).resolves.toMatchObject({ status: "ok", revision: 1 });
  const correction = fact(1, "east");
  const receipt = await worker.memory(correction);
  expect(receipt).toMatchObject({ status: "ok", revision: 2, epoch: 2 });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory(correction)).resolves.toEqual(receipt);
  await expect(resumed.memory(fact(1, "north"))).resolves.toEqual({ status: "conflict" });
  await expect(resumed.memory({ ...correction, scope: { ...scope, generation: 2 } })).resolves.toEqual({ status: "blocked" });
  await expect(resumed.memory({ op: "inspect", scope, subject: "plan" })).resolves.toMatchObject({
    status: "ok", epoch: 2, items: [{ revision: 2, assertion: { value: "east" } }],
  });
});

mac("serializes two opposite edges and rejects the retried cycle across the full graph", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  for (const [i, name] of ["A","B","C","D"].entries()) {
    await expect(worker.memory(goal(i, name))).resolves.toMatchObject({ status: "ok" });
  }
  const both = await Promise.all([worker.memory(goal(4, "A", 2)), worker.memory(goal(4, "B", 1))]);
  expect(both.map(row => row.status)).toEqual(["ok", "conflict"]);
  for (const [i, name, target] of [[5, "B", 3], [6, "C", 4]] as const) {
    await expect(worker.memory(goal(i, name, target))).resolves.toMatchObject({ status: "ok" });
  }
  await expect(worker.memory(goal(7, "D", 5))).resolves.toEqual({ status: "conflict" });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory({ op: "reverse", scope, revision: 4 })).resolves.toMatchObject({
    status: "ok", epoch: 7, links: [{ kind: "requires", revision: 7 }],
  });
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({
    status: "ok", epoch: 7, jobs: [4,5,6,7].map(revision => ({ revision, dueAt: 1 })),
  });
});

mac("hides expired conversation even on historical replay and preserves an independent goal", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const old = Date.now() - 720 * 3600000;
  const quote = { ...fact(0, ""), event: { ...fact(0, "").event, from: old,
    assertion: { kind: "quote", speaker: "user", text: "private excerpt" } } } as const;
  await expect(worker.memory(quote)).resolves.toEqual({ status: "blocked" });
  await expect(worker.memory(goal(0, "plan"))).resolves.toMatchObject({ status: "ok" });
  await expect(worker.memory({ op: "inspect", scope, subject: "plan" })).resolves.toMatchObject({
    status: "ok", items: [{ assertion: { kind: "commitment" } }],
  });
});

mac("rejects downgrade, a mismatched key, unsafe permissions and missing data without replacement", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "private fixture value"));
  await worker.stop();
  const [entry] = options.enrollments;
  const blocked = { status: "blocked" };
  for (const enrollments of [[], [entry, entry], [{ ...entry, key: options.key }],
    [{ ...entry, key: randomBytes(32) }], [{ ...entry, key: Buffer.alloc(0) }],
    [{ ...entry, scope: { ...scope, account: "" } }]]) {
    await expect(startAdvisoryService({ ...options, enrollments })).rejects.toMatchObject(blocked);
  }
  const path = join(options.root, (await readdir(options.root)).find(name => name.startsWith("memory-"))!);
  const bytes = await readFile(path);
  for (const marker of ["SQLite format", "private fixture value", entry.key]) expect(bytes.includes(marker)).toBe(false);
  await chmod(path, 0o644);
  await expect(launch()).rejects.toMatchObject(blocked);
  await chmod(path, 0o600);
  await withTransaction({ path, key: entry.key, create: false, migrations: [async () => {}, async () => {}] },
    tx => tx.run("PRAGMA user_version=9"));
  await expect(launch()).rejects.toMatchObject(blocked);
  await unlink(path);
  await expect(launch()).rejects.toMatchObject(blocked);
  await expect(startAdvisoryService({ ...options, enrollments: [{ ...entry, create: true }] })).rejects.toMatchObject(blocked);
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

mac("upgrades plain advice explicitly and isolates two enrollment keys and the ordinary viewer", async () => {
  const { options } = await fixture();
  const plain = await startAdvisoryService({ ...options, create: true, enrollments: [] });
  try {
    await plain.submit({ id: "ordinary", text: "regular change", proposal: "review", revision: 1 });
    await expect(plain.memory(fact(0, "private"))).resolves.toEqual({ status: "blocked" });
  } finally {
    await plain.stop();
  }
  await expect(startAdvisoryService(options)).rejects.toMatchObject({ status: "blocked" });
  const first = options.enrollments[0];
  const sibling = { scope: { ...scope, account: "other" }, key: randomBytes(32) };
  const both = await startAdvisoryService({ ...options, enrollments: [first, sibling].map(e => ({ ...e, create: true })) });
  const other = fact(0, "sibling");
  try {
    await expect(both.memory(fact(0, "first"))).resolves.toMatchObject({ revision: 1 });
    await expect(both.memory({ ...other, scope: sibling.scope, event: { ...other.event, scope: sibling.scope } }))
      .resolves.toMatchObject({ revision: 1 });
    await expect(both.inbox()).resolves.toEqual([{ id: "ordinary", note: "review" }]);
    await expect(both.read()).resolves.toMatchObject({ items: [{ id: "ordinary", text: "regular change" }] });
    await expect(both.memory({ ...other, scope: sibling.scope })).resolves.toEqual({ status: "blocked" });
  } finally {
    await both.stop();
  }
  const only = await startAdvisoryService({ ...options, enrollments: [sibling] });
  try {
    const read = { op: "inspect", subject: "plan", scope } as const;
    await expect(only.memory(read)).resolves.toEqual({ status: "blocked" });
    await expect(only.memory({ ...read, scope: sibling.scope })).resolves.toMatchObject({
      items: [{ assertion: { value: "sibling" } }],
    });
  } finally {
    await only.stop();
    sibling.key.fill(0);
  }
});

mac("rejects malformed or lossy IPC fields before reserving an ID", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const input = fact(0, "good");
  for (const command of [
    { ...input, expiresAt: Number.NaN },
    { ...input, event: { ...input.event, until: Infinity } },
    { ...input, event: { ...input.event, extra: true } },
    { ...input, links: [{ kind: "supports" as const, revision: 1, hidden: true }] },
    { op: "due" as const, scope, unexpected: true },
  ]) await expect(worker.memory(command)).resolves.toEqual({ status: "blocked" });
  await expect(worker.memory(input)).resolves.toMatchObject({ revision: 1, epoch: 1 });
});

mac("a correction withdraws transitive evidence and its due work across restart", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "earlier"));
  const derived = fact(1, "derived");
  await expect(worker.memory({ ...derived, event: { ...derived.event, subject: "derived" },
    links: [{ kind: "supports", revision: 1 }] })).resolves.toMatchObject({ revision: 2 });
  await expect(worker.memory({ ...goal(2, "review"), links: [{ kind: "supports", revision: 2 }] }))
    .resolves.toMatchObject({ revision: 3 });
  await expect(worker.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [{ revision: 3 }] });
  await expect(worker.memory(fact(3, "corrected"))).resolves.toMatchObject({ revision: 4 });
  await expect(worker.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [] });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [] });
  await expect(resumed.memory({ op: "inspect", scope, subject: "review" })).resolves.toMatchObject({ items: [] });
});

mac("selects a subject and pages deadlines and reverse links among ten thousand distractors", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(goal(0, "root"));
  await worker.stop();
  const path = join(options.root, (await readdir(options.root)).find(name => name.startsWith("memory-"))!);
  await withTransaction({ path, key: options.enrollments[0].key, create: false, migrations: [async () => {}, async () => {}] }, async tx => {
    await tx.run(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<10015)
      INSERT INTO evidence SELECT i,'item'||i,'key'||i,assertion,learnedAt,starts,ends,expiresAt,CASE WHEN i>=10002 THEN 0 ELSE 2 END
      FROM n CROSS JOIN evidence WHERE revision=1`);
    await tx.run("INSERT INTO jobs SELECT revision,CASE WHEN revision>=10002 THEN 0 ELSE 2 END FROM evidence WHERE revision>1");
    await tx.run("INSERT INTO edges SELECT revision,CASE WHEN revision>=10002 THEN 1 ELSE revision-1 END,'requires' FROM evidence WHERE revision>2");
    await tx.run("UPDATE control SET revision=10015,epoch=10015");
  });
  const resumed = await launch();
  await expect(resumed.memory({ op: "inspect", scope, subject: "item10015" })).resolves.toMatchObject({
    items: [{ revision: 10015 }],
  });
  const ids = Array.from({ length: 14 }, (_, i) => i + 10002);
  const links = ids.map(revision => ({ revision, kind: "requires" }));
  const jobs = ids.map(revision => ({ revision, dueAt: 0 }));
  await expect(resumed.memory({ op: "reverse", scope, revision: 1 })).resolves.toMatchObject({
    links: links.slice(0, 12), next: 10013,
  });
  await expect(resumed.memory({ op: "reverse", scope, revision: 1, after: 10013 })).resolves.toMatchObject({
    links: links.slice(12), next: null,
  });
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({
    jobs: jobs.slice(0, 12), next: jobs[11],
  });
  const page = await resumed.memory({ op: "due", scope, after: jobs[11]! });
  if (page.status !== "ok" || page.op !== "due") throw Error("Missing due page");
  expect(page.jobs.slice(0, 3)).toEqual([...jobs.slice(12), { revision: 1, dueAt: 1 }]);
});

mac("pages prerequisite dependents on the current open goal while keeping support revision-specific", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(goal(0, "required"));
  for (let i = 1; i <= 14; i++) {
    await expect(worker.memory(goal(i, "dependent-" + i, 1))).resolves.toMatchObject({ status: "ok" });
  }
  await worker.memory({ ...goal(15, "supported"), links: [{ kind: "supports", revision: 1 }] });
  await worker.memory(goal(16, "additional"));
  await expect(worker.memory(goal(17, "required", 17))).resolves.toMatchObject({ revision: 18 });
  const links = Array.from({ length: 14 }, (_, i) => ({ revision: i + 2, kind: "requires" }));
  const reverse = { op: "reverse", scope, revision: 18 } as const;
  await expect(worker.memory({ ...reverse, revision: 1 })).resolves.toMatchObject({ links: [] });
  await expect(worker.memory(reverse)).resolves.toMatchObject({ links: links.slice(0, 12), next: 13 });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory({ ...reverse, after: 13 })).resolves.toMatchObject({ links: links.slice(12), next: null });
  const close = goal(18, "required");
  await expect(resumed.memory({ op: "write", scope, event: { ...close.event,
    assertion: { ...close.event.assertion, status: "complete" } } })).resolves.toMatchObject({ revision: 19 });
  for (const revision of [1, 18, 19]) {
    await expect(resumed.memory({ ...reverse, revision })).resolves.toMatchObject({ links: [] });
  }
});

mac("compares the checkpoint epoch after receipt replay when observations are no-ops", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const event = { ...fact(0, "").event, assertion: { kind: "calendar", occurrence: "date", version: "v",
    order: 1, observedAt: 1, status: "present" } } as const;
  await worker.memory({ op: "write", scope, event });
  const first = { op: "write", scope, event: { ...event, expectedRevision: 1, requestId: "first" }, cursor: "A" } as const;
  await expect(worker.memory(first)).resolves.toEqual({ status: "conflict" });
  const update = { ...first, expectedEpoch: 1 };
  const stale = { ...update, event: { ...update.event, requestId: "next" }, cursor: "B", progress: 5 };
  const receipt = { op: "write", status: "ok", revision: 1, epoch: 2 };
  await expect(Promise.all([worker.memory(update), worker.memory(stale)])).resolves.toEqual([receipt, { status: "conflict" }]);
  await expect(worker.memory({ op: "due", scope })).resolves.toMatchObject({ cursor: "A", progress: 0, epoch: 2 });
  await expect(worker.memory({ ...stale, expectedEpoch: 2 })).resolves.toMatchObject({ revision: 1, epoch: 3 });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory(update)).resolves.toEqual(receipt);
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({ cursor: "B", progress: 5, epoch: 3 });
});

mac("rejects a correction that withdraws its own direct or transitive support", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const supporting = (revision: number) => [{ kind: "supports" as const, revision }];
  await worker.memory(fact(0, "retained"));
  const derived = fact(1, "related");
  await expect(worker.memory({ ...derived, event: { ...derived.event,
    assertion: { ...derived.event.assertion, attribute: "related" } }, links: supporting(1) }))
    .resolves.toMatchObject({ revision: 2 });
  const edit = fact(2, "replacement");
  for (const target of [1, 2]) {
    await expect(worker.memory({ ...edit, links: supporting(target) })).resolves.toEqual({ status: "conflict" });
    await expect(worker.memory({ op: "inspect", scope, subject: "plan" })).resolves.toMatchObject({
      revision: 2, epoch: 2, cursor: null, progress: 0, items: [{ revision: 2 }, { revision: 1 }],
    });
  }
  await expect(worker.memory(edit)).resolves.toMatchObject({ status: "ok", revision: 3, epoch: 3 });
});

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { randomBytes } from "node:crypto";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { expect, it } from "vitest";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const lease = { scope, epoch: 0 };
const query = { lease, request: "Where is the plan?", subject: "plan", citations: [] };

mac("withdraws advice on correction and rejects review of a stale citation", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await expect(worker.memory(fact(0, "west"))).resolves.toMatchObject({ revision: 1 });
  const result = await worker.suggest({ ...query, citations: [1], nextStep: "Go west", reason: "Confirmed location",
    change: { action: "correct", expectedRevision: 1, target: 1, requestId: "move", assertion: fact(1, "north").event.assertion } });
  expect(result).toMatchObject({ status: "ready", evidence: [{ revision: 1 }], nextStep: "Go west" });
  await expect(worker.memory(fact(1, "east"))).resolves.toMatchObject({ revision: 2 });
  expect((await worker.read()).advisories ?? []).toEqual([]);
  await expect(worker.review(result.proposal!.ref, () => true)).resolves.toEqual({ status: "conflict" });
  expect((await worker.suggest(query)).evidence).toMatchObject([{ revision: 2, assertion: { value: "east" } }]);
});

const commitment = { kind: "commitment", owner: "user", status: "open" } as const;
const allow = () => true;
const due = { from: 1, until: 10 };
type Worker = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["launch"]>>;
async function approve(worker: Worker, input: Parameters<Worker["suggest"]>[0]) {
  const view = await worker.suggest(input);
  expect(view).toMatchObject({ status: "ready", subject: input.subject, account: input.lease!.scope.account });
  const result = await worker.review(view.proposal!.ref, allow);
  expect(result).toEqual({ status: input.change!.action === "forget" ? "forgotten" : "saved",
    revision: input.change!.expectedRevision + 1, id: view.id });
  await expect(worker.review(view.proposal!.ref, allow)).resolves.toEqual({ status: "conflict" });
}

mac("tracks an approved prerequisite across restart and rejects a transitive cycle", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  for (const [i, subject] of ["move", "clear", "prepare", "decorate"].entries()) {
    await approve(worker, { ...query, subject, citations: i ? [i] : [], nextStep: "Start with the move",
      reason: "Needs space", change: { action: "save", requestId: subject, expectedRevision: i,
        assertion: commitment, due, links: i ? [{ kind: "requires", revision: i }] : [] } });
  }
  await worker.stop();
  const resumed = await launch();
  const lookup = { ...query, subject: "prepare" };
  const graph = await resumed.suggest(lookup);
  expect(graph).toMatchObject({ nextStep: "Start with the move", evidence: [
    { revision: 3, due, links: [{ kind: "requires", revision: 2 }] },
    { revision: 2, links: [{ kind: "requires", revision: 1 }] }, { revision: 1, subject: "move" },
  ] });
  await expect(resumed.suggest({ ...query, subject: "move", citations: [4],
    change: { action: "correct", expectedRevision: 4, target: 1, requestId: "cycle",
      links: [{ kind: "requires", revision: 4 }], assertion: commitment } })).resolves.toEqual({ status: "conflict" });
  expect((await resumed.suggest(lookup)).evidence).toEqual(graph.evidence);
  await approve(resumed, { ...query, subject: "decorate", change: { action: "forget", target: 4, expectedRevision: 4,
    requestId: "forget-deep" } });
  await expect(resumed.memory({ op: "inspect", scope, subject: "decorate" })).resolves.toMatchObject({ items: [] });
});

mac("traces both sources and suppresses historical, due and replayed work after forgetting", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "west"));
  const other = fact(1, "east");
  await worker.memory({ ...other, event: { ...other.event, subject: "backup" } });
  const track = { ...query, subject: "route" };
  await approve(worker, { ...track, citations: [1, 2], nextStep: "Compare routes", reason: "Two places",
    change: { action: "save", assertion: commitment, requestId: "route", expectedRevision: 2, due } });
  await worker.stop();
  const resumed = await launch();
  const view = await resumed.suggest(track);
  expect(view).toMatchObject({ nextStep: "Compare routes", evidence: [
    { revision: 3, links: [{ revision: 1 }, { revision: 2 }] }, { revision: 1 }, { revision: 2 },
  ] });
  const knownAt = Date.now();
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [{ revision: 3 }] });
  await approve(resumed, { ...query, change: { action: "forget", target: 1, expectedRevision: 3, requestId: "remove" } });
  expect((await resumed.read()).advisories ?? []).toEqual([]);
  await resumed.stop();
  const restarted = await launch();
  await restarted.memory(fact(0, "west"));
  await expect(restarted.memory(fact(4, "west"))).resolves.toEqual({ status: "conflict" });
  for (const subject of ["route", "plan"]) {
    await expect(restarted.memory({ op: "inspect", scope, subject, knownAt })).resolves.toMatchObject({ items: [] });
    await expect(restarted.suggest({ ...query, subject })).resolves.toMatchObject({ evidence: [] });
  }
  await expect(restarted.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [] });
  await expect(restarted.suggest({ ...query, subject: "backup" })).resolves.toMatchObject({ evidence: [{ revision: 2 }] });
});

mac("requires a fresh session and never promotes tentative support to confirmed tracking", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const old = fact(0, "inference");
  await expect(worker.memory({ ...old, event: { ...old.event, from: Date.now(), assertion: { kind: "tentative", speaker: "model", text: "west" } } })).resolves.toMatchObject({ revision: 1 });
  await expect(worker.suggest({ ...query, citations: [1], subject: "route",
    change: { action: "save", assertion: commitment, requestId: "route", expectedRevision: 1 } })).resolves.toEqual({ status: "blocked" });
  const correction = { ...query, change: { action: "correct", target: 1, requestId: "correction",
    assertion: fact(1, "east").event.assertion, expectedRevision: 1 } } as const;
  const proposal = await worker.suggest(correction);
  let checks = 0;
  await expect(worker.review(proposal.proposal!.ref, () => ++checks === 1)).resolves.toEqual({ status: "blocked" });
  expect(checks).toBe(2);
  await expect(worker.review(proposal.proposal!.ref, allow)).resolves.toEqual({ status: "conflict" });
  await approve(worker, correction);
  await worker.stop();
  const resumed = await launch();
  expect((await resumed.suggest(query)).evidence).toMatchObject([{ revision: 2, assertion: { value: "east" } }]);
});

mac("keeps the same name separate across accounts and asks once without exposing evidence", async () => {
  const { options } = await fixture();
  const second = { ...scope, account: "personal" };
  const enrollments = [...options.enrollments, { scope: second, key: randomBytes(32) }];
  const launch = (create: boolean) => startAdvisoryService({ ...options, enrollments, create });
  const worker = await launch(true);
  try {
    for (const [account, value] of [[scope, "west"], [second, "east"]] as const) {
      const row = fact(0, value);
      await expect(worker.memory({ ...row, scope: account, event: { ...row.event, subject: "Sam", scope: account } }))
        .resolves.toMatchObject({ revision: 1 });
    }
  } finally { await worker.stop(); }
  const resumed = await launch(false);
  try {
    const sam = { ...query, subject: "Sam", request: "Which Sam?", lease: null };
    await resumed.suggest(sam);
    const clarification = await resumed.suggest(sam);
    expect(clarification).toEqual({ status: "clarify", id: expect.any(String) });
    expect((await resumed.read()).advisories).toEqual([clarification]);
    await expect(resumed.clarify(clarification.id!, lease, allow)).resolves.toMatchObject({ evidence: [{ assertion: { value: "west" } }] });
    await expect(resumed.suggest({ ...sam, lease: { scope: second, epoch: 0 } }))
      .resolves.toMatchObject({ evidence: [{ assertion: { value: "east" } }] });
    expect((await resumed.read()).advisories).toHaveLength(2);
  } finally { await resumed.stop(); }
});

mac("refuses a low-level replacement of an approved decision and transitive tentative support", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await approve(worker, { ...query, change: { action: "save", requestId: "keep", expectedRevision: 0,
    assertion: fact(0, "west").event.assertion } });
  await expect(worker.memory(fact(1, "other"))).resolves.toEqual({ status: "conflict" });
  const context = fact(1, "inference");
  await expect(worker.memory({ ...context, event: { ...context.event, subject: "guess", from: Date.now(),
    assertion: { kind: "tentative", speaker: "model", text: "west" } } })).resolves.toMatchObject({ revision: 2 });
  const linked = fact(2, "west");
  await expect(worker.memory({ ...linked, event: { ...linked.event, subject: "linked" },
    links: [{ kind: "supports", revision: 2 }] })).resolves.toMatchObject({ revision: 3 });
  await expect(worker.suggest({ ...query, subject: "route", citations: [3],
    change: { action: "save", assertion: commitment, requestId: "route", expectedRevision: 3 } })).resolves.toEqual({ status: "blocked" });
});

mac("withdraws a stale next step and due work when its reviewed prerequisite changes", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await approve(worker, { ...query, change: { action: "save", requestId: "plan", expectedRevision: 0, assertion: commitment } });
  await approve(worker, { ...query, subject: "room", citations: [1], nextStep: "Clear space",
    change: { action: "save", requestId: "room", expectedRevision: 1, assertion: commitment, due,
      links: [{ kind: "requires", revision: 1 }] } });
  await approve(worker, { ...query, change: { action: "correct", requestId: "cancel", expectedRevision: 2,
    target: 1, assertion: { ...commitment, status: "abandoned" } } });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [] });
  await expect(resumed.suggest({ ...query, subject: "room" })).resolves.toMatchObject({ evidence: [] });
});

mac.each([false, true])("fences old workers after approval and preserves the reader setting (%s)", async enabled => {
  const { options } = await fixture();
  const launch = (create = false) => startAdvisoryService({ ...options, create, ...(enabled && { syntheticGoogle: true }) });
  const worker = await launch(true);
  try {
    await approve(worker, { ...query, change: { action: "save", requestId: "keep", expectedRevision: 0,
      assertion: fact(0, "west").event.assertion } });
  } finally { await worker.stop(); }
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  const old = { path: join(options.root, file), key: options.enrollments[0].key, create: false,
    migrations: Array.from({ length: 5 }, () => async () => {}) };
  await expect(withTransaction(old, tx => tx.all("SELECT 1"))).rejects.toThrow("Unsupported transaction schema");
  const resumed = await launch();
  try {
    expect((await resumed.sources())[0]?.epoch).toBe(0);
    expect(Boolean((await resumed.sources())[0]?.google)).toBe(enabled);
    await expect(resumed.suggest(query)).resolves.toMatchObject({ evidence: [{ revision: 1 }] });
  } finally { await resumed.stop(); }
});

mac("erases forgotten SQL content and dependent jobs while preserving the encrypted journal", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "private-west"));
  await approve(worker, { ...query, subject: "private-route", citations: [1], nextStep: "private-follow",
    reason: "private-reason", change: { action: "save", requestId: "private-id", expectedRevision: 1,
      assertion: commitment, due } });
  await approve(worker, { ...query, change: { action: "forget", target: 1, expectedRevision: 2, requestId: "forget" } });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.memory({ op: "inspect", scope, subject: "private-route" })).resolves.toMatchObject({ items: [] });
  await resumed.stop();
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  await withTransaction({ path: join(options.root, file), key: options.enrollments[0].key, create: false,
    migrations: Array.from({ length: 6 }, () => async () => {}) }, async tx => {
    const rows = await tx.all("SELECT * FROM evidence ORDER BY revision");
    expect(JSON.stringify(rows)).not.toMatch(/private-|plan|place/);
    expect(rows).toEqual([1, 2, 3].map(revision => ({ revision, field: expect.stringMatching(/^[a-f0-9]{64}$/),
      subject: "", assertion: "{}", learnedAt: 0, starts: 0, ends: null, expiresAt: 0, expectedDueAt: null })));
    for (const table of ["reviewed", "edges", "jobs"]) expect(await tx.all("SELECT * FROM " + table)).toEqual([]);
    expect(await tx.all("SELECT revision,epoch FROM control")).toEqual([{ revision: 3, epoch: 3 }]);
    expect(await tx.all("SELECT * FROM receipts")).toHaveLength(3);
  });
});

mac("reads the complete approved four-step chain after restart without restating it", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  for (const [i, subject] of ["move", "clear", "prepare", "decorate"].entries()) {
    await approve(worker, { ...query, subject, citations: i ? [i] : [], nextStep: "Start with the move",
      change: { action: "save", requestId: subject, expectedRevision: i,
        assertion: commitment, links: i ? [{ kind: "requires", revision: i }] : [] } });
  }
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.suggest({ ...query, subject: "decorate" })).resolves.toMatchObject({
    nextStep: "Start with the move", evidence: [4, 3, 2, 1].map(revision => ({ revision })),
  });
});

mac("rejects unrenderable review dates at the JavaScript time boundary", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const max = 8640000000000000;
  const suggest = (until: number) => worker.suggest({ ...query, change: { action: "save",
    requestId: "deadline", expectedRevision: 0, assertion: commitment, due: { from: max - 1, until } } });
  for (const time of [Number.MAX_SAFE_INTEGER, max + 1]) await expect(suggest(time)).resolves.toEqual({ status: "blocked" });
  expect((await worker.read()).advisories ?? []).toEqual([]);
  await expect(suggest(max)).resolves.toMatchObject({ status: "ready" });
});

mac("withholds a proposal when its saved form would exceed the evidence budget", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const citations: number[] = [];
  for (let i = 0; i < 12; i++) {
    const source = fact(i, "west");
    await expect(worker.memory({ ...source, event: { ...source.event, subject: "source" + i } }))
      .resolves.toMatchObject({ revision: i + 1 });
    citations.push(i + 1);
  }
  await expect(worker.suggest({ ...query, citations, nextStep: "Compare sources", change: { action: "save",
    requestId: "over", expectedRevision: 12, assertion: commitment } })).resolves.toEqual({ status: "conflict" });
  expect((await worker.read()).advisories ?? []).toEqual([]);
});

mac("clarifies the held question once with an exact active lease and fresh session", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "west"));
  const unresolved = { ...query, lease: null };
  const question = await worker.suggest(unresolved);
  const id = question.id!;
  await expect(worker.clarify(id, lease, () => false)).resolves.toEqual({ status: "blocked" });
  await expect(worker.suggest({ ...unresolved, request: "Other question" })).resolves.toEqual({ status: "conflict" });
  await expect(worker.clarify("stale", lease, allow)).resolves.toEqual({ status: "conflict" });
  await expect(worker.clarify(id, { ...lease, epoch: 1 }, allow)).resolves.toEqual({ status: "blocked" });
  await expect(worker.clarify(id, { ...lease, scope: { ...scope, account: "unavailable" } }, allow))
    .resolves.toEqual({ status: "blocked" });
  await expect(worker.clarify(id, { ...lease, change: { action: "forget" } } as typeof lease, allow))
    .resolves.toEqual({ status: "blocked" });
  expect((await worker.read()).advisories).toEqual([question]);
  let notices = 0;
  const unsubscribe = worker.subscribe(() => { notices++; });
  const result = await worker.clarify(id, lease, allow);
  expect(result).toMatchObject({ status: "ready", request: query.request, subject: query.subject, account: scope.account,
    revision: 1, evidence: [{ assertion: { value: "west" } }] });
  expect(result.proposal).toBeUndefined();
  expect(notices).toBe(1);
  unsubscribe();
  expect((await worker.read()).advisories).toEqual([result]);
  await expect(worker.clarify(id, lease, allow)).resolves.toEqual({ status: "conflict" });
});

mac("clears unresolved text and linked advice when another request forgets evidence", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "private-west"));
  const request = "Is private-west still current?";
  const question = await worker.suggest({ ...query, lease: null, request });
  await expect(worker.suggest({ ...query, subject: "route", request, citations: [1], nextStep: "private-west" }))
    .resolves.toMatchObject({ status: "ready" });
  await approve(worker, { ...query, change: { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } });
  await expect(worker.clarify(question.id!, lease, allow)).resolves.toEqual({ status: "conflict" });
  expect((await worker.read()).advisories ?? []).toEqual([]);
});

mac("preserves a pending review across clarification and direct lookups until evidence changes", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "west"));
  const change = { action: "correct", expectedRevision: 1, target: 1, requestId: "correct",
    assertion: fact(1, "north").event.assertion } as const;
  const proposal = await worker.suggest({ ...query, change });
  const question = await worker.suggest({ ...query, lease: null });
  await expect(worker.clarify(question.id!, lease, allow)).resolves.toEqual({ status: "conflict" });
  await expect(worker.suggest(query)).resolves.toEqual({ status: "conflict" });
  expect((await worker.read()).advisories).toEqual([proposal, question]);
  await worker.memory(fact(1, "east"));
  await expect(worker.clarify(question.id!, lease, allow)).resolves.toMatchObject({ evidence: [{ revision: 2 }] });
  await expect(worker.review(proposal.proposal!.ref, allow)).resolves.toEqual({ status: "conflict" });
});

mac("invalidates ambiguous questions when an enrollment disconnects", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const question = await worker.suggest({ ...query, lease: null });
  await expect(worker.changeSource({ ...lease, action: "disconnect" })).resolves.toMatchObject({ state: "disconnected" });
  expect((await worker.read()).advisories ?? []).toEqual([]);
  await expect(worker.clarify(question.id!, lease, allow)).resolves.toEqual({ status: "conflict" });
});

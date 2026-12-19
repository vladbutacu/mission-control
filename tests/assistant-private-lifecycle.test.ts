import { withTransaction } from "../src/core/storage/transactions.ts";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { startAdvisoryService, startPrivateViewer } from "../src/assistant/service/supervisor.ts";
import { expect, it } from "vitest";
import { fact, fixture, scope, goal } from "./helpers/assistant-memory-storage.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

function client(origin: string) {
  return (token: string, route: string, headers = {}) => fetch(origin + "/v1/" + route, {
    method: "POST", headers: { Origin: origin, Authorization: "Bearer " + token, ...headers },
  });
}

const mac = it.runIf(process.platform === "darwin");

mac("rejects a delayed local result across pause and fresh reconciliation", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const started = latch();
  const finish = latch();
  const lease = { scope, epoch: 0 };
  const pending = worker.runScoped(lease, async () => {
    started.resolve();
    await finish.promise;
    return fact(0, "late");
  });
  await started.promise;
  await expect(worker.changeSource({ ...lease, action: "pause" })).resolves.toEqual({ scope, epoch: 1, state: "paused" });
  await expect(worker.memory(fact(0, "paused"), 1)).resolves.toEqual({ status: "blocked" });
  await expect(worker.changeSource({ scope, epoch: 1, action: "resume" })).resolves.toEqual({ scope, epoch: 2, state: "active" });
  finish.resolve();
  await expect(pending).resolves.toEqual({ status: "blocked" });
  await expect(worker.memory(fact(0, "fresh"), 2)).resolves.toMatchObject({ status: "ok", revision: 1 });
});

mac("locks one account, persists pending removal and rejects a replayed job after recovery", async () => {
  const { options } = await fixture();
  const sibling = { ...scope, account: "sibling" };
  const enrollments = [...options.enrollments, { scope: sibling, key: randomBytes(32) }];
  const launch = (create = false) => startAdvisoryService({ ...options, enrollments, create });
  const worker = await launch(true);
  try {
    await worker.memory(goal(0, "private"));
    const other = fact(0, "retained");
    await worker.memory({ ...other, scope: sibling, event: { ...other.event, scope: sibling } });
    expect(await worker.changeSource({ scope, action: "purge", epoch: 0 })).toBeNull();
    await expect(worker.changeSource({ scope, action: "disconnect", epoch: 0 })).resolves.toMatchObject({ state: "disconnected" });
    await expect(worker.memory({ op: "due", scope }, 1)).resolves.toEqual({ status: "blocked" });
    await expect(worker.changeSource({ scope, action: "purge", epoch: 1 })).resolves.toMatchObject({ state: "deleting" });
    process.kill(worker.pid, "SIGKILL");
    await worker.exited;
  } finally { await worker.stop(); }
  for (let i = 0; i < 2; i++) {
    const resumed = await launch();
    try {
      expect(await resumed.sources()).toEqual([{ scope, state: "removed", epoch: 3 }, { scope: sibling, state: "active", epoch: 0 }]);
      await expect(resumed.memory(goal(0, "private"))).resolves.toEqual({ status: "blocked" });
      await expect(resumed.memory({ op: "inspect", scope: sibling, subject: "plan" })).resolves.toMatchObject({
        items: [{ assertion: { value: "retained" } }],
      });
      expect((await readdir(options.root)).filter(file => file.startsWith("memory-"))).toHaveLength(1);
    } finally { await resumed.stop(); }
  }
});

mac("binds protected previews to a session and drops a delayed review after another window disconnects", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const started = latch();
  const finish = latch();
  let delay = false;
  const viewer = await startPrivateViewer({ ...worker, async sources() {
    const result = await worker.sources();
    if (delay) {
      delay = false;
      started.resolve();
      await finish.promise;
    }
    return result;
  } });
  const post = client(viewer.origin);
  async function session() {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const { sources } = await (await post(token, "inbox")).json();
    expect(sources).toHaveLength(1);
    return { token, ref: sources[0].ref };
  }
  try {
    const a = await session();
    const b = await session();
    const preview = (user: typeof a) => post(user.token, "sources/preview", { "X-Source": user.ref, "X-Action": "disconnect" });
    const { review } = await (await preview(b)).json();
    const confirm = (token: string) => post(token, "sources/confirm", { "X-Review": review });
    expect((await confirm(a.token)).ok).toBe(false);
    delay = true;
    const pending = preview(a);
    await started.promise;
    expect((await confirm(b.token)).ok).toBe(true);
    finish.resolve();
    expect((await pending).status).toBe(409);
    expect((await confirm(b.token)).ok).toBe(false);
    expect((await worker.sources())[0]?.state).toBe("disconnected");
  } finally { finish.resolve(); await viewer.stop(); }
});

mac("returns locked when a window revokes a queued confirmation", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const started = latch();
  const finish = latch();
  const viewer = await startPrivateViewer({ ...worker, async changeSource(change, allowed) {
    started.resolve();
    await finish.promise;
    return worker.changeSource(change, allowed);
  } });
  const post = client(viewer.origin);
  try {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const { sources } = await (await post(token, "inbox")).json();
    const { review } = await (await post(token, "sources/preview", { "X-Source": sources[0].ref, "X-Action": "pause" })).json();
    const pending = post(token, "sources/confirm", { "X-Review": review });
    await started.promise;
    await post(token, "lock");
    finish.resolve();
    expect((await pending).status).toBe(401);
    expect((await worker.sources())[0]?.state).toBe("active");
  } finally { finish.resolve(); await viewer.stop(); }
});

mac("rejects incomplete catch-up when a stored review points at non-commitment evidence", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "ordinary"));
  await worker.changeSource({ scope, epoch: 0, action: "pause" });
  await worker.stop();
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  await withTransaction({ path: join(options.root, file), key: options.enrollments[0].key, create: false,
    migrations: [async () => {}, async () => {}] }, tx => tx.run("INSERT INTO jobs VALUES(1,1)"));
  const resumed = await launch();
  expect(await resumed.changeSource({ scope, epoch: 1, action: "resume" })).toBeNull();
  expect((await resumed.sources())[0]?.state).toBe("paused");
});

mac("requires a fresh epoch across restart and writes only a non-content removal receipt", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(goal(0, "private marker"));
  await worker.changeSource({ scope, action: "pause", epoch: 0 });
  await worker.stop();
  const resumed = await launch();
  expect(await resumed.sources()).toEqual([{ scope, state: "paused", epoch: 1 }]);
  expect(await resumed.changeSource({ scope, action: "resume", epoch: 0 })).toBeNull();
  expect(await resumed.changeSource({ scope: { ...scope, generation: 2 }, action: "resume", epoch: 1 })).toBeNull();
  await expect(resumed.changeSource({ scope, action: "resume", epoch: 1 })).resolves.toMatchObject({ state: "active" });
  await expect(resumed.memory({ op: "due", scope }, 2)).resolves.toMatchObject({ jobs: [{ revision: 1 }] });
  await resumed.changeSource({ scope, action: "disconnect", epoch: 2 });
  await resumed.changeSource({ scope, action: "purge", epoch: 3 });
  await expect(resumed.changeSource({ scope, action: "finish", epoch: 4 })).resolves.toMatchObject({ state: "removed", epoch: 5 });
  await resumed.stop();
  expect((await readdir(options.root)).sort()).toEqual(["advice.db", "owner.db"]);
  const previous = { path: join(options.root, "advice.db"), key: options.key, create: false,
    migrations: [async () => {}, async () => {}] };
  await expect(withTransaction(previous, tx => tx.all("SELECT * FROM enrollments"))).rejects.toThrow("Unsupported");
  const rows = await withTransaction({ ...previous, migrations: [...previous.migrations, async () => {}] },
    tx => tx.all("SELECT * FROM enrollments"));
  expect(rows).toEqual([{ slot: expect.stringMatching(/^[0-9a-f]{64}$/), keyId: expect.stringMatching(/^removed-[0-9a-f]{64}$/),
    epoch: 5, state: "removed" }]);
});

mac("distinguishes a stale confirmation from an unavailable enrollment store", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  const viewer = await startPrivateViewer(worker);
  const post = client(viewer.origin);
  try {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    async function prepare(action: string) {
      const { sources } = await (await post(token, "inbox")).json();
      const { review } = await (await post(token, "sources/preview", { "X-Source": sources[0].ref, "X-Action": action })).json();
      return () => post(token, "sources/confirm", { "X-Review": review });
    }
    const stale = await prepare("pause");
    await worker.changeSource({ scope, epoch: 0, action: "pause" });
    expect((await stale()).status).toBe(409);
    const unavailable = await prepare("resume");
    const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
    await unlink(join(options.root, file));
    expect((await unavailable()).status).toBe(503);
    expect((await worker.sources())[0]?.state).toBe("paused");
  } finally { await viewer.stop(); }
});

mac("cancels paused work immediately and leaves sibling work running", async () => {
  const { options } = await fixture();
  const sibling = { ...scope, account: "sibling" };
  const worker = await startAdvisoryService({ ...options, create: true,
    enrollments: [...options.enrollments, { scope: sibling, key: randomBytes(32) }] });
  const finish = latch();
  function begin(target: typeof scope) {
    const started = latch();
    let signal: AbortSignal | undefined;
    const pending = worker.runScoped({ scope: target, epoch: 0 }, async current => {
      signal = current;
      started.resolve();
      await finish.promise;
      return { op: "due", scope: target };
    });
    return { started: started.promise, pending, aborted: () => signal?.aborted };
  }
  try {
    const a = begin(scope);
    const b = begin(sibling);
    await Promise.all([a.started, b.started]);
    await worker.changeSource({ scope, epoch: 0, action: "pause" });
    expect(a.aborted()).toBe(true);
    expect(b.aborted()).toBe(false);
    await worker.changeSource({ scope: sibling, epoch: 0, action: "disconnect" });
    expect(b.aborted()).toBe(true);
    finish.resolve();
    await expect(Promise.all([a.pending, b.pending])).resolves.toEqual([{ status: "blocked" }, { status: "blocked" }]);
  } finally { finish.resolve(); await worker.stop(); }
});

mac("denies a mixed owner launch before opening storage", async () => {
  const { options } = await fixture();
  const other = { scope: { ...scope, owner: "another" }, key: randomBytes(32) };
  const result = await startAdvisoryService({ ...options, create: true, enrollments: [...options.enrollments, other] })
    .catch(() => null);
  await result?.stop();
  expect(await readdir(options.root)).toEqual([]);
  expect(result).toBeNull();
});

for (const mutation of ["DELETE FROM jobs", "UPDATE jobs SET dueAt=42"]) {
  mac("blocks resume after schedule damage " + mutation, async () => {
    const { launch, options } = await fixture();
    const worker = await launch(true);
    await worker.memory(goal(0, "review"));
    await worker.changeSource({ scope, epoch: 0, action: "pause" });
    await worker.stop();
    const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
    const path = join(options.root, file);
    await withTransaction({ path, key: options.enrollments[0].key, create: false,
      migrations: [async () => {}, async () => {}] }, tx => tx.run(mutation));
    const resumed = await launch();
    expect(await resumed.changeSource({ scope, epoch: 1, action: "resume" })).toBeNull();
    expect((await resumed.sources())[0]?.state).toBe("paused");
  });
}

mac("notifies viewers when cleanup fails and retries on startup", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: "disconnect" });
  await worker.changeSource({ scope, epoch: 1, action: "purge" });
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  const obstruction = join(options.root, file + "-journal");
  await mkdir(obstruction);
  let updates = 0;
  worker.subscribe(() => updates++);
  expect(await worker.changeSource({ scope, epoch: 2, action: "finish" })).toBeNull();
  expect(await worker.sources()).toEqual([{ scope, epoch: 2, state: "deleting", cleanupBlocked: true }]);
  expect(updates).toBe(1);
  await worker.stop();
  await rmdir(obstruction);
  expect(await (await launch()).sources()).toEqual([{ scope, epoch: 3, state: "removed" }]);
});

for (const action of ["stop", "exit"]) {
  mac("aborts cooperative pending work on worker " + action, async () => {
    const { launch } = await fixture();
    const worker = await launch(true);
    const started = latch();
    const pending = worker.runScoped({ scope, epoch: 0 }, async signal => {
      started.resolve();
      await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return fact(0, "late");
    });
    await started.promise;
    if (action === "exit") process.kill(worker.pid, "SIGKILL");
    else await worker.stop();
    await worker.exited;
    await expect(pending).resolves.toEqual({ status: "blocked" });
  });
}

mac("migrates the recorded schedule once and prevents an old writer opening that enrollment", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  await worker.memory(goal(0, "review"));
  await worker.memory(fact(1, "other"));
  await worker.changeSource({ scope, epoch: 0, action: "pause" });
  await worker.stop();
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  const v1 = { path: join(options.root, file), key: options.enrollments[0].key, create: false, migrations: [async () => {}] };
  const v2 = { ...v1, migrations: [...v1.migrations, async () => {}] };
  await withTransaction(v2, async tx => {
    await tx.run("ALTER TABLE evidence DROP COLUMN expectedDueAt");
    await tx.run("PRAGMA user_version=1");
  });
  const upgraded = await launch();
  await expect(upgraded.changeSource({ scope, epoch: 1, action: "resume" })).resolves.toMatchObject({ state: "active" });
  await expect(upgraded.memory({ op: "due", scope }, 2)).resolves.toMatchObject({ jobs: [{ revision: 1, dueAt: 1 }] });
  await upgraded.stop();
  await expect(withTransaction(v1, tx => tx.all("SELECT * FROM evidence"))).rejects.toThrow("Unsupported");
  expect(await withTransaction(v2, tx => tx.all("SELECT expectedDueAt FROM evidence ORDER BY revision")))
    .toEqual([{ expectedDueAt: 1 }, { expectedDueAt: null }]);
});

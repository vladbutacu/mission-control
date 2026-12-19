import { execFileSync } from "node:child_process";
import { onboardProject } from "../src/core/projects/registry.ts";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAttachment, saveUploadedAttachment } from "../src/core/attachments/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createRun, listAllRuns } from "../src/core/tasks/runs.ts";
import { createTask, getTask } from "../src/core/tasks/tasks.ts";
import { loadHarnessSettings, updateHarnessSettings } from "../src/core/settings.ts";
import { captureMemoryPage, getMemoryPage } from "../src/memory/store.ts";
import { listReviewInbox } from "../src/core/tasks/review-inbox.ts";
import { listOperationalHistory, queueOperationalTaskEvent, recordOperationalEvent } from "../src/core/tasks/history.ts";
import { createServer } from "../src/server/app.ts";
import request from "supertest";
import { runTaskTurn } from "../src/daemon/processor.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../src/runners/types.ts";
import {
  acquireStateBackupLock,
  BACKUP_EXCLUSIVE_LOCK_PATH,
  createStateBackup,
  restoreStateBackup,
  runInStateWriteContext,
  withStateWriteLease
} from "../src/core/backup/archive.ts";
import { updateTask } from "../src/core/tasks/tasks.ts";
import { runBackupCommand } from "../src/server/backup-cli.ts";

class GatedRunner implements AgentRunner {
  agent = "codex";
  private resolveResult: ((result: AgentTurnResult) => void) | undefined;
  private result: AgentTurnResult | undefined;

  runTurn(_request: AgentTurnRequest): Promise<AgentTurnResult> {
    return new Promise((resolve) => {
      if (this.result) resolve(this.result);
      else this.resolveResult = resolve;
    });
  }

  finish(): void {
    this.resolve({ reply: "Finished the recovery drill.", exitCode: 0, command: "test runner", rawLog: "" });
  }

  abort(): void {
    this.resolve({ reply: "Stopped the recovery drill.", exitCode: 1, command: "test runner", rawLog: "", blockedReason: "Stopped by test" });
  }

  private resolve(result: AgentTurnResult): void {
    this.result = result;
    this.resolveResult?.(result);
    this.resolveResult = undefined;
  }
}

async function enrollForBackup(root: string) {
  execFileSync("git", ["init", "-q", "orchard"], { cwd: root });
  return (await onboardProject(root, { repoPath: path.join(root, "orchard") })).id;
}

describe("state backup and restore", () => {
  let base: string;
  let source: string;
  let archive: string;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "mc-backup-"));
    source = path.join(base, "source");
    archive = path.join(base, "recovery.mcbk");
    await ensureHarnessRepository(source);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("excludes the rebuildable operational history search index from state backups", async () => {
    await recordOperationalEvent(source, {
      id: "backup-history-index", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved",
      outcome: "success", summary: "Approved a plan.", taskId: "task-1", taskTitle: "Backup test"
    });

    const manifest = await createStateBackup(source, archive);

    expect(manifest.files.some((file) => file.path === "data/state/history-index.json" || file.path.startsWith("data/state/history-index/"))).toBe(false);
    expect(manifest.exclusions).toContain("Rebuildable operational history search index");
  });

  it("restores tasks, runs, settings, project memory, and attachments through application reads", async () => {
    const attachment = await saveUploadedAttachment(source, {
      filename: "evidence.txt",
      data: Buffer.from("attached evidence"),
      source: "intake"
    });
    const task = await createTask(source, {
      title: "Recover the incident",
      description: "Use the attached record.",
      source: "manual",
      attachmentIds: [attachment.id]
    });
    const run = await createRun(source, {
      taskId: task.id,
      taskTitle: task.title,
      agent: task.agent,
      status: "completed",
      startedAt: "2026-11-30T12:00:00.000Z",
      completedAt: "2026-11-30T12:01:00.000Z",
      artifacts: ["summary.md"]
    });
    await mkdir(path.join(source, "data", "runs", run.id), { recursive: true });
    await writeFile(path.join(source, "data", "runs", run.id, "summary.md"), "Restored run summary\n");
    await updateHarnessSettings(source, { theme: "light" });
    const projectId = await enrollForBackup(source);
    await captureMemoryPage(source, projectId, {
      slug: "recovery/decision",
      title: "Recovery decision",
      type: "decision",
      content: "Keep the operator's recovery notes."
    });
    await writeFile(path.join(source, "data", "state", "history-events.json"), JSON.stringify({
      version: 1,
      events: [{
        id: `${task.id}:plan:1`, taskId: task.id, taskTitle: task.title, kind: "plan",
        eventTime: "2026-11-30T12:00:00.000Z", actor: "codex", summary: "Plan v1 needs review",
        action: "review_requested", outcome: "pending"
      }, {
        id: "history:restore-check", taskId: task.id, taskTitle: task.title,
        eventTime: "2026-11-30T12:01:00.000Z", actor: "operator", summary: "Approved the recovery drill plan.",
        action: "plan_approved", outcome: "success"
      }]
    }));
    await writeFile(path.join(source, "data", "state", "stage-model-pools.json"), JSON.stringify({
      overrides: [{ id: "custom", modelEnv: { ANTHROPIC_AUTH_TOKEN: "private-provider-secret", ANTHROPIC_BASE_URL: "https://private.example" } }]
    }));
    await writeFile(path.join(source, "data", "state", "connector-tokens.json"), '{"clickup":{"accessToken":"must not ship"}}\n');

    const manifest = await createStateBackup(source, archive);
    const restored = path.join(base, "restored");
    await restoreStateBackup(archive, restored, source);

    expect(manifest.version).toBe(1);
    expect(manifest.files.some((file) => file.path === `data/runs/${run.id}/summary.md`)).toBe(true);
    expect(manifest.exclusions).toContain("Connector credentials: data/state/connector-tokens.json");
    expect((await getTask(restored, task.id))?.attachments?.[0]?.id).toBe(attachment.id);
    expect((await listAllRuns(restored)).map(({ id }) => id)).toContain(run.id);
    expect(await readFile(path.join(restored, "data", "runs", run.id, "summary.md"), "utf8")).toBe("Restored run summary\n");
    expect((await loadHarnessSettings(restored)).theme).toBe("light");
    expect((await getMemoryPage(restored, projectId, "recovery/decision")).content).toContain("operator's recovery notes");
    expect((await listReviewInbox(restored)).entries[0]).toMatchObject({ id: `${task.id}:plan:1`, outcome: "pending" });
    expect((await listOperationalHistory(restored, { taskId: task.id })).entries).toContainEqual(
      expect.objectContaining({ id: "history:restore-check", action: "plan_approved", actor: "operator" })
    );
    expect(await getAttachment(restored, attachment.id)).toMatchObject({ filename: "evidence.txt", size: 17 });
    await expect(readFile(path.join(restored, "data", "state", "connector-tokens.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const archiveBytes = await readFile(archive);
    expect(archiveBytes.includes(Buffer.from("must not ship"))).toBe(false);
    expect(archiveBytes.includes(Buffer.from("private-provider-secret"))).toBe(false);
    expect(archiveBytes.includes(Buffer.from("https://private.example"))).toBe(false);
  });

  it("flushes committed task history before restore changes the archived task", async () => {
    const task = await createTask(source, {
      title: "Preserve the archived decision",
      description: "A committed decision is still pending in the history outbox.",
      source: "manual",
      workflowId: "bugfix"
    });
    const run = await createRun(source, {
      taskId: task.id,
      taskTitle: task.title,
      agent: task.agent,
      status: "running",
      startedAt: "2026-12-01T12:00:00.000Z",
      artifacts: []
    });
    const committedTask = await updateTask(source, task.id, (current) => ({ ...current, runId: run.id }));
    await queueOperationalTaskEvent(source, committedTask, {
      id: "history:archived-decision",
      eventTime: "2026-12-01T12:01:00.000Z",
      actor: "operator",
      action: "plan_approved",
      outcome: "success",
      summary: "Approved the archived plan.",
      taskId: task.id,
      taskTitle: task.title
    });
    await createStateBackup(source, archive);

    const restored = path.join(base, "restored-outbox");
    await restoreStateBackup(archive, restored);
    await getTask(restored, task.id);

    expect((await listOperationalHistory(restored, { taskId: task.id })).entries)
      .toContainEqual(expect.objectContaining({ id: "history:archived-decision", action: "plan_approved" }));
  });

  it("rejects corruption and populated restore destinations without publishing partial state", async () => {
    await createStateBackup(source, archive);
    const archiveBytes = await readFile(archive);
    archiveBytes[archiveBytes.length - 1] = (archiveBytes.at(-1) ?? 0) ^ 0xff;
    const corrupt = path.join(base, "corrupt.mcbk");
    await writeFile(corrupt, archiveBytes);
    const restored = path.join(base, "restored");

    await expect(restoreStateBackup(corrupt, restored)).rejects.toThrow(/checksum/i);
    await expect(readFile(path.join(restored, "data", "state", "tasks.json"))).rejects.toMatchObject({ code: "ENOENT" });

    await ensureHarnessRepository(restored);
    await writeFile(path.join(restored, "operator.txt"), "keep");
    await expect(restoreStateBackup(archive, restored)).rejects.toThrow(/empty destination/i);
    expect(await readFile(path.join(restored, "operator.txt"), "utf8")).toBe("keep");
  });

  it("holds a writer lease through a complete mutation so backup cannot snapshot mid-write", async () => {
    let releaseWriter!: () => void;
    const writerWait = new Promise<void>((resolve) => { releaseWriter = resolve; });
    const writer = withStateWriteLease(source, "test writer", async () => writerWait);
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(createStateBackup(source, archive, { waitMs: 20 })).rejects.toThrow(/active writer/i);
    releaseWriter();
    await writer;
    await expect(createStateBackup(source, archive)).resolves.toMatchObject({ version: 1 });
  });

  it("supports scheduled backup creation from inside its scheduler writer lease", async () => {
    await expect(withStateWriteLease(source, "scheduler tick", () =>
      createStateBackup(source, archive, { waitMs: 100 })
    )).resolves.toMatchObject({ version: 1 });
  });

  it("lets nested writes drain after another backup requests exclusion", async () => {
    let startNested!: () => void;
    let nestedStarted!: () => void;
    const nestedGate = new Promise<void>((resolve) => { startNested = resolve; });
    const nestedEntered = new Promise<void>((resolve) => { nestedStarted = resolve; });
    const release = await import("../src/core/backup/coordination.ts").then(({ acquireStateWriteLease }) =>
      acquireStateWriteLease(source, "long operation"));
    const operation = runInStateWriteContext(source, release, async () => {
      await nestedGate;
      await withStateWriteLease(source, "completion callback", async () => {
        nestedStarted();
        await writeFile(path.join(source, "data", "state", "late-write.txt"), "complete");
      });
    });
    const backup = createStateBackup(source, archive, { waitMs: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    startNested();
    await nestedEntered;
    await operation;
    await release();
    await expect(backup).resolves.toMatchObject({ version: 1 });
    expect((await import("../src/core/backup/archive.ts").then(({ verifyStateBackup }) => verifyStateBackup(archive)))
      .files.some(({ path: file }) => file === "data/state/late-write.txt")).toBe(true);
  });

  it("keeps a detached memory capture inside its parent turn lease", async () => {
    const projectId = await enrollForBackup(source);
    let writeEntered!: () => void;
    let finishWrite!: () => void;
    const entered = new Promise<void>((resolve) => { writeEntered = resolve; });
    const writeGate = new Promise<void>((resolve) => { finishWrite = resolve; });
    const { acquireStateWriteLease, withStateWriteLease } = await import("../src/core/backup/coordination.ts");
    const releaseTurn = await acquireStateWriteLease(source, "agent turn");
    let capture!: Promise<unknown>;
    runInStateWriteContext(source, releaseTurn, () => {
      capture = withStateWriteLease(source, "memory capture", async () => {
        writeEntered();
        await writeGate;
        return captureMemoryPage(source, projectId, {
          slug: "lease-test",
          title: "Lease test",
          type: "decision",
          content: "A detached memory capture must finish before the snapshot."
        });
      });
    });
    await entered;
    const draining = releaseTurn();

    await expect(createStateBackup(source, archive, { waitMs: 30 })).rejects.toThrow(/active writer/i);

    finishWrite();
    await capture;
    await draining;
    const manifest = await createStateBackup(source, archive);
    expect(manifest.files.some((file) => file.path === "data/state/projects/" + projectId + "/notes.db")).toBe(true);
    const target = path.join(base, "lease-restored");
    await restoreStateBackup(archive, target, source);
    expect((await getMemoryPage(target, projectId, "lease-test")).content).toContain("before the snapshot.");
  });

  it("keeps the snapshot excluded until a fire-and-forget agent turn finishes writing", async () => {
    const task = await createTask(source, {
      title: "Live recovery drill",
      description: "Hold the run open until the test releases it.",
      source: "manual"
    });
    const runner = new GatedRunner();
    try {
      const turn = await runTaskTurn(source, task.id, { runner, wait: false });
      expect(turn?.execution).toBe("running");
      await expect(createStateBackup(source, archive, { waitMs: 30 })).rejects.toThrow(/active writer/i);

      runner.finish();
      const deadline = Date.now() + 2_000;
      while ((await listAllRuns(source)).some((run) => run.status === "running") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await listAllRuns(source)).some((run) => run.status === "running")).toBe(false);
      await expect(createStateBackup(source, archive)).resolves.toMatchObject({ version: 1 });
    } finally {
      runner.abort();
    }
  });

  it("refuses API operations while a consistent backup snapshot is held", async () => {
    const app = createServer({ root: source, testMode: true });
    const release = await acquireStateBackupLock(source);
    try {
      await request(app)
        .post("/api/does-not-exist")
        .set("Host", "localhost:4827")
        .expect(503);
    } finally {
      await release();
    }
  });

  it("makes in-flight work and automatic jobs inert until operator reconciliation", async () => {
    const activeTask = await createTask(source, {
      title: "Interrupted task",
      description: "Inspect the interrupted attempt.",
      source: "manual"
    });
    const activeRun = await createRun(source, {
      taskId: activeTask.id,
      taskTitle: activeTask.title,
      agent: activeTask.agent,
      status: "running",
      startedAt: "2026-11-30T12:00:00.000Z",
      artifacts: []
    });
    await updateTask(source, activeTask.id, (task) => ({
      ...task,
      runId: activeRun.id,
      currentActivity: "Calling the provider"
    }));
    await mkdir(path.join(source, "data", "state", "projects", "proj-example"), { recursive: true });
    await writeFile(path.join(source, "data", "state", "autonomy-jobs.json"), JSON.stringify([
      { id: "clickup-ticket-sync", status: "active", runMode: "automatic", schedule: "every-5m" }
    ]));
    await writeFile(path.join(source, "data", "state", "projects", "proj-example", "autonomy-jobs.json"), JSON.stringify([
      { id: "external-sync", status: "active", runMode: "automatic", schedule: "every-5m" }
    ]));
    await mkdir(path.join(source, "data", "state", "intake-sessions"), { recursive: true });
    await writeFile(path.join(source, "data", "state", "intake-sessions", "global.json"), JSON.stringify({
      id: "intake-session", scope: { kind: "global" }, queue: [{ id: "queued-classification", status: "pending" }]
    }));
    await updateTask(source, activeTask.id, (task) => ({
      ...task,
      pendingForgeHandoffRunId: "never-replay-this-connector-action"
    }));

    await createStateBackup(source, archive);
    const restored = path.join(base, "restored");
    await restoreStateBackup(archive, restored);

    expect(await getTask(restored, activeTask.id)).toMatchObject({ interruptedAt: expect.any(String), runId: activeRun.id });
    expect((await listOperationalHistory(restored, { taskId: activeTask.id })).entries)
      .toEqual([expect.objectContaining({ action: "restore_recovery_required", actor: "system", outcome: "interrupted" })]);
    expect(await getTask(restored, activeTask.id)).not.toHaveProperty("currentActivity");
    expect((await listAllRuns(restored)).find(({ id }) => id === activeRun.id)).toMatchObject({
      status: "interrupted",
      blockedReason: expect.stringContaining("Restored from a state backup")
    });
    expect(JSON.parse(await readFile(path.join(restored, "data", "state", "autonomy-jobs.json"), "utf8"))[0].status).toBe("paused");
    expect(JSON.parse(await readFile(path.join(restored, "data", "state", "projects", "proj-example", "autonomy-jobs.json"), "utf8"))[0].status).toBe("paused");
    expect(JSON.parse(await readFile(path.join(restored, "data", "state", "intake-sessions", "global.json"), "utf8")).queue[0])
      .toMatchObject({ status: "failed", error: expect.stringContaining("Retry this intake item") });
    expect(await getTask(restored, activeTask.id)).not.toHaveProperty("pendingForgeHandoffRunId");
  });

  it("recovers a dead backup lock and refuses archive paths aliased inside the state root", async () => {
    const lockPath = path.join(source, BACKUP_EXCLUSIVE_LOCK_PATH);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, JSON.stringify({ pid: Number.MAX_SAFE_INTEGER, owner: "dead-process" }));
    await symlink(path.join(source, "data", "state"), path.join(base, "state-alias"));

    await expect(createStateBackup(source, path.join(base, "state-alias", "nested.mcbk"))).rejects.toThrow(/outside the state root/i);
    await expect(createStateBackup(source, archive)).resolves.toMatchObject({ version: 1 });

    const symlinkTarget = path.join(base, "target-alias");
    await symlink(path.join(base, "restored"), symlinkTarget);
    await expect(restoreStateBackup(archive, symlinkTarget)).rejects.toThrow(/symbolic link/i);
  });

  it("recovers an interrupted restore lock owned by a dead process", async () => {
    await createStateBackup(source, archive);
    const restored = path.join(base, "restore-after-crash");
    await writeFile(`${restored}.restore.lock`, JSON.stringify({ pid: Number.MAX_SAFE_INTEGER, owner: "dead-restore" }));

    await expect(restoreStateBackup(archive, restored)).resolves.toMatchObject({ version: 1 });
    expect(await readFile(path.join(restored, "data", "state", "tasks.json"), "utf8")).toContain("[]");
  });

  it("does not let concurrent restores reclaim each other's stale destination lock", async () => {
    await createStateBackup(source, archive);
    const restored = path.join(base, "restore-race");
    await writeFile(`${restored}.restore.lock`, JSON.stringify({ pid: Number.MAX_SAFE_INTEGER, owner: "dead-restore" }));

    const results = await Promise.allSettled([
      restoreStateBackup(archive, restored),
      restoreStateBackup(archive, restored)
    ]);

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect(await readFile(path.join(restored, "data", "state", "tasks.json"), "utf8")).toContain("[]");
  });

  it("does not let concurrent backups reclaim each other's stale exclusive lock", async () => {
    await writeFile(path.join(source, "data", "state", "large-state.txt"), "backup state ".repeat(300_000));
    const lockPath = path.join(source, BACKUP_EXCLUSIVE_LOCK_PATH);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, JSON.stringify({ pid: Number.MAX_SAFE_INTEGER, owner: "dead-backup" }));

    const results = await Promise.allSettled([
      createStateBackup(source, path.join(base, "first.mcbk")),
      createStateBackup(source, path.join(base, "second.mcbk"))
    ]);

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
  });

  it("runs the local create and restore command surface", async () => {
    const created = await runBackupCommand(["create", archive], source);
    expect(created).toContain("Created verified state backup");
    const restored = await runBackupCommand(["restore", archive, path.join(base, "restored")], source);
    expect(restored).toContain("paused for operator reconciliation");
    await expect(runBackupCommand(["restore", archive], source)).rejects.toThrow(/Usage:/);
  });
});

import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import request from "supertest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { createTask } from "../src/core/tasks/tasks.ts";
import { listReviewInbox } from "../src/core/tasks/review-inbox.ts";
import { acquireStateBackupLock, restoreStateBackup } from "../src/core/backup/archive.ts";
import {
  configureBackupSchedule,
  getBackupSchedule,
  runScheduledBackup,
  type ScheduledBackupResult
} from "../src/core/backup/schedule.ts";
import { ui } from "../src/ui/app/state.ts";
import { BackupSchedulePanel } from "../src/ui/features/system/backup-schedule.tsx";
import type { AppState } from "../src/ui/app/types.ts";

function archivePath(result: ScheduledBackupResult): string {
  if (result.status !== "success") throw new Error(`Expected a scheduled backup, got ${result.status}.`);
  return result.archivePath;
}

describe("scheduled state backups", () => {
  let base: string;
  let root: string;
  let destination: string;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "mc-backup-schedule-"));
    root = path.join(base, "harness");
    destination = path.join(base, "archives");
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("creates a verified, restorable scheduled copy and exposes its success", async () => {
    const task = await createTask(root, {
      title: "Scheduled recovery record",
      description: "Keep the operator history with scheduled backups.",
      source: "manual"
    });
    await writeFile(path.join(root, "data", "state", "history-events.json"), JSON.stringify({
      version: 1,
      events: [{
        id: `${task.id}:plan:1`, taskId: task.id, taskTitle: task.title, kind: "plan",
        eventTime: "2026-11-30T12:00:00.000Z", actor: "codex", summary: "Plan v1 needs review",
        action: "review_requested", outcome: "pending"
      }]
    }));
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 3 });
    const installationId = (await getBackupSchedule(root)).installationId;

    const result = await runScheduledBackup(root);

    expect(result).toMatchObject({ status: "success", archivePath: expect.stringContaining("mission-control-state-") });
    expect(await getBackupSchedule(root)).toMatchObject({
      enabled: true,
      destination,
      intervalHours: 24,
      retentionCount: 3,
      lastSuccessfulBackup: expect.objectContaining({ archivePath: archivePath(result) }),
      latestFailure: null
    });
    const restored = path.join(base, "restored");
    await restoreStateBackup(archivePath(result), restored);
    expect((await listReviewInbox(restored)).entries[0]).toMatchObject({ id: `${task.id}:plan:1`, outcome: "pending" });
    expect(await getBackupSchedule(restored)).toMatchObject({ enabled: false, restorePaused: true });
    expect((await getBackupSchedule(restored)).installationId).not.toBe(installationId);
  });

  it("exposes schedule controls and status through the server API", async () => {
    const app = createServer({ root, testMode: true });

    await request(app)
      .get("/api/backups/schedule")
      .set("Host", "localhost:4827")
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ enabled: false, retentionCount: 7 }));
    await request(app)
      .put("/api/backups/schedule")
      .set("Host", "localhost:4827")
      .send({ enabled: true, destination, intervalHours: 12, retentionCount: 2 })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ enabled: true, intervalHours: 12, retentionCount: 2 }));
    await request(app)
      .get("/api/state")
      .set("Host", "localhost:4827")
      .expect(200)
      .expect(({ body }) => expect(body.backupSchedule).toMatchObject({ enabled: true, destination }));
    await request(app)
      .put("/api/backups/schedule")
      .set("Host", "localhost:4827")
      .send({ enabled: true, destination, intervalHours: 12, retentionCount: 31 })
      .expect(400);
  });

  it("renders labeled destination, cadence, retention, and recovery status controls", () => {
    ui.data = {
      root,
      connectors: {},
      tasks: [],
      runs: [],
      memoryPages: [],
      autonomyJobs: [],
      backupSchedule: {
        enabled: true,
        destination,
        intervalHours: 24,
        retentionCount: 3,
        installationId: "test-installation",
        restorePaused: false,
        lastAttemptAt: "2026-12-01T10:00:00.000Z",
        lastSuccessfulBackup: { archivePath: path.join(destination, "latest.mcbk"), completedAt: "2026-12-01T10:00:00.000Z" },
        latestFailure: null,
        latestRotationFailure: null
      }
    } as unknown as AppState;

    const markup = renderToString(h(BackupSchedulePanel, {}));

    expect(markup).toContain("Destination folder");
    expect(markup).toMatch(/<details class="system-disclosure"><summary>Backup settings<\/summary>/);
    expect(markup).toContain("Backup interval (hours)");
    expect(markup).toContain("Keep verified copies");
    expect(markup).toContain("Last successful backup");
    expect(markup).not.toContain("Latest attempt");
    expect(markup).toContain("latest.mcbk");
    ui.data = null;
  });

  it("rotates only verified scheduled archives after a new copy succeeds", async () => {
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 1 });
    const manualArchive = path.join(destination, "operator-copy.mcbk");
    await import("../src/core/backup/archive.ts").then(({ createStateBackup }) => createStateBackup(root, manualArchive));

    const first = await runScheduledBackup(root);
    const second = await runScheduledBackup(root, { force: true });

    expect(archivePath(first)).not.toBe(archivePath(second));
    expect((await readdir(destination)).filter((name) => name.endsWith(".mcbk")).sort())
      .toEqual([path.basename(manualArchive), path.basename(archivePath(second))].sort());
    await expect(readFile(manualArchive)).resolves.toBeTruthy();
  });

  it("preserves good copies and reports destination failures", async () => {
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 1 });
    const good = await runScheduledBackup(root);
    const blockedDestination = path.join(base, "not-a-directory");
    await writeFile(blockedDestination, "preserve this file");
    await configureBackupSchedule(root, { enabled: true, destination: blockedDestination, intervalHours: 24, retentionCount: 1 });

    await expect(runScheduledBackup(root, { force: true })).resolves.toMatchObject({ status: "failure" });

    expect(await readFile(archivePath(good))).toBeTruthy();
    expect(await getBackupSchedule(root)).toMatchObject({
      lastSuccessfulBackup: expect.objectContaining({ archivePath: archivePath(good) }),
      latestFailure: expect.objectContaining({ message: expect.any(String) })
    });
    await expect(readFile(blockedDestination, "utf8")).resolves.toBe("preserve this file");

    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 1 });
    await expect(runScheduledBackup(root)).resolves.toMatchObject({ status: "success" });
  });

  it("merges completion status into configuration saved while a run is in flight", async () => {
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 2 });
    const archiveModule = await import("../src/core/backup/archive.ts");
    const createArchive = archiveModule.createStateBackup;
    let entered!: () => void;
    let finish!: () => void;
    const creating = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(archiveModule, "createStateBackup").mockImplementation(async (...args) => {
      entered();
      await hold;
      return createArchive(...args);
    });

    try {
      const run = runScheduledBackup(root);
      await creating;
      const changedDestination = path.join(base, "changed-destination");
      await configureBackupSchedule(root, {
        enabled: false,
        destination: changedDestination,
        intervalHours: 48,
        retentionCount: 4
      });
      finish();

      await expect(run).resolves.toMatchObject({ status: "success" });
      await expect(getBackupSchedule(root)).resolves.toMatchObject({
        enabled: false,
        destination: path.resolve(changedDestination),
        intervalHours: 48,
        retentionCount: 4,
        lastSuccessfulBackup: expect.objectContaining({ archivePath: expect.any(String) })
      });
    } finally {
      finish();
      vi.restoreAllMocks();
    }
  });

  it("serializes concurrent runs so they cannot prune each other's active output", async () => {
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 2 });

    const results = await Promise.all([
      runScheduledBackup(root),
      runScheduledBackup(root, { force: true })
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual(["busy", "success"]);
    const archives = (await readdir(destination)).filter((name) => name.endsWith(".mcbk"));
    expect(archives).toHaveLength(1);
  });

  it("retries temporary manual-backup contention at the next scheduler check", async () => {
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 2 });
    const release = await acquireStateBackupLock(root);
    const failed = await runScheduledBackup(root, { waitMs: 20 });
    await release();

    expect(failed.status).toBe("failure");
    await expect(runScheduledBackup(root)).resolves.toMatchObject({ status: "success" });
  });

  it("rotates only this installation's archives in a shared destination", async () => {
    const secondRoot = path.join(base, "second-harness");
    await ensureHarnessRepository(secondRoot);
    await configureBackupSchedule(root, { enabled: true, destination, intervalHours: 24, retentionCount: 1 });
    await configureBackupSchedule(secondRoot, { enabled: true, destination, intervalHours: 24, retentionCount: 1 });
    const first = await runScheduledBackup(root);
    const second = await runScheduledBackup(secondRoot);
    const installationId = (await getBackupSchedule(root)).installationId;
    const renamedManualCopy = path.join(destination, `mission-control-state-${installationId}-manual-copy.mcbk`);
    await copyFile(archivePath(first), renamedManualCopy);
    await runScheduledBackup(root, { force: true });

    const latestFirst = (await getBackupSchedule(root)).lastSuccessfulBackup!.archivePath;
    expect((await readdir(destination)).filter((name) => name.endsWith(".mcbk")).sort()).toEqual([
      path.basename(archivePath(second)),
      path.basename(renamedManualCopy),
      path.basename(latestFirst)
    ].sort());
    await expect(readFile(archivePath(second))).resolves.toBeTruthy();
    await expect(readFile(renamedManualCopy)).resolves.toBeTruthy();
  });
});

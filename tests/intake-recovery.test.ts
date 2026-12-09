import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { getIntakeSession } from "../src/core/intake/intake.ts";
import { writeIntakeSessionFile } from "../src/core/intake/session.ts";
import { recoverInterruptedIntake } from "../src/core/intake/recovery.ts";

it("makes unfinished requests retryable on startup and preserves conversation history", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "intake-recovery-"));
  try {
    await ensureHarnessRepository(root);
    for (const scope of [{ kind: "global" as const }, { kind: "project" as const, projectId: "project-a" }]) {
      const session = await getIntakeSession(root, scope);
      await writeIntakeSessionFile(root, {
        ...session,
        messages: [{ id: "message", author: "operator", body: "Fix it", createdAt: "2026-01-01T00:00:00.000Z" }],
        queue: [
          { id: "running", messageId: "message", status: "running", activity: "starting up", createdAt: "2026-01-01T00:00:00.000Z" },
          { id: "pending", messageId: "message", status: "pending", createdAt: "2026-01-01T00:00:00.000Z" },
          { id: "done", messageId: "message", status: "completed", createdAt: "2026-01-01T00:00:00.000Z" }
        ]
      });
    }
    await recoverInterruptedIntake(root);
    for (const scope of [{ kind: "global" as const }, { kind: "project" as const, projectId: "project-a" }]) {
      const session = await getIntakeSession(root, scope);
      expect(session.messages).toHaveLength(1);
      expect(session.queue?.map((item) => item.status)).toEqual(["failed", "failed", "completed"]);
      expect(session.queue?.[0]?.error).toMatch(/interrupted/i);
      expect(session.queue?.[1]?.error).toMatch(/interrupted/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not mistake an unrelated live process for the previous server", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "intake-pid-"));
  try {
    await ensureHarnessRepository(root);
    const { readRunningServerInfo, writeServerInfo } = await import("../src/server/control.ts");
    await writeServerInfo(root, { pid: process.pid, port: 4827, host: "127.0.0.1", startedAt: "" });
    expect(await readRunningServerInfo(root)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

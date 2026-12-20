import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { startAdvisoryService } from "../../src/assistant/service/supervisor.ts";

export const scope = { owner: "owner", account: "calendar", generation: 1 };

export async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mc-advisory-")));
  const options = { enabled: true, root, key: randomBytes(32), create: false,
    enrollments: [{ scope, key: randomBytes(32) }] } as const;
  const workers: Awaited<ReturnType<typeof startAdvisoryService>>[] = [];
  onTestFinished(async () => {
    for (const worker of workers) await worker.stop();
    options.key.fill(0);
    for (const enrollment of options.enrollments) enrollment.key.fill(0);
    await rm(root, { recursive: true, force: true });
  });
  async function launch(create = false) {
    const worker = await startAdvisoryService({ ...options, create });
    workers.push(worker);
    return worker;
  }
  return { launch, options };
}

export function fact(expectedRevision: number, value: string) {
  return { op: "write", scope, event: { scope, expectedRevision, requestId: "edit-" + expectedRevision,
    subject: "plan", from: 0, until: null, assertion: { kind: "fact", attribute: "place", value } } } as const;
}

export function goal(expectedRevision: number, subject: string, requires?: number) {
  return { op: "write", scope, event: { scope, expectedRevision, requestId: subject + expectedRevision,
    subject, from: 0, until: null, assertion: { kind: "commitment", owner: "user", status: "open" } },
    dueAt: 1, links: requires ? [{ kind: "requires" as const, revision: requires }] : [] } as const;
}

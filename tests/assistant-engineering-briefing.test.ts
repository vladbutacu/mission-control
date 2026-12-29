import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openPersonalStore } from "../src/assistant/personal/store.ts";
import { briefingService } from "../src/assistant/personal/briefings.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mc-briefing-"));
  await ensureHarnessRepository(root);
  const store = await openPersonalStore(join(root, "personal"));
  onTestFinished(async () => { store.close(); await rm(root, { force: true, recursive: true }); });
  const start = Date.parse("2027-03-12T13:00Z");
  const generation = vi.fn(() => "allowed");
  const snapshot = vi.fn(async () => ({ observedAt: "", projects: [{
    name: "Portal", state: "current" as const, blocked: 1, active: 1, open: 3,
    tickets: ["blocked","awaiting_review","active"].map(reason => ({
      title: reason + " ticket", reason, url: "http://127.0.0.1:4827/#/task/" + reason, updatedAt: "2027-03-11T00:00:00.000Z"
    }))
  }] }));
  const settings = async () => ({ destination: "local", projects: [{ ref: "one", name: "Portal", granted: true }] });
  const open = () => briefingService(store, { generation, settings, snapshot }, "America/New_York");
  const service = open();
  const client = {};
  const request = { action: "preview" as const, projects: ["one"], request: "Every weekday at 9am" };
  const submit = (input: Parameters<typeof service.command>[1]) =>
    service.command(client, input, "http://127.0.0.1:4827", () => true, start);
  const preview = (await submit(request)).preview!;
  return { start, service, submit, request, preview, generation, snapshot, open };
}

it("clarifies missing time, previews across DST and compares the sample to manual triage without scheduling", async () => {
  const { submit, request, preview, service } = await setup();
  expect(preview.next.slice(0, 2).map(t => new Date(t).toISOString())).toEqual(["2027-03-12T14:00:00.000Z", "2027-03-15T13:00:00.000Z"]);
  const { sample } = await submit({ action: "sample", ref: preview.ref });
  expect(sample).toContain("blocked ticket");
  expect(sample).toContain("awaiting_review ticket");
  expect(sample).not.toContain("active ticket");
  expect((await service.settings()).schedules).toEqual([]);
  expect((await submit({ ...request, request: "Every weekday" })).clarify).toBeTruthy();
});

it("commits once after sleep, stays quiet on restart and hides history after permission loss", async () => {
  const { submit, preview, service, open, generation } = await setup();
  await submit({ action: "confirm", ref: preview.ref });
  const due = preview.next[1]!;
  await Promise.all([service.tick(due), open().tick(due)]);
  expect((await service.settings()).schedules[0]!.history).toHaveLength(1);
  await open().tick(preview.next[2]!);
  expect((await service.settings()).schedules[0]!.history[0]?.summary).toContain("Unchanged");
  generation.mockReturnValue("none");
  await service.tick(preview.next[2]! + 100);
  const row = (await service.settings()).schedules[0]!;
  expect(row.paused).toBe(true);
  expect(JSON.stringify(row)).not.toContain("blocked ticket");
});

it("records failed reads and requires a current revision for recovery", async () => {
  const { submit, preview, service, snapshot } = await setup();
  await submit({ action: "confirm", ref: preview.ref });
  snapshot.mockRejectedValueOnce(Error("private failure"));
  await service.tick(preview.next[0]!);
  const row = (await service.settings()).schedules[0]!;
  expect(row.history[0]?.failed).toBe(true);
  expect(row.paused).toBe(true);
  await submit({ action: "resume", id: row.id, revision: row.revision });
  await expect(submit({ action: "remove", id: row.id, revision: row.revision })).rejects.toThrow();
});

it("keeps a paused briefing paused through edits, and pauses on a changed dashboard", async () => {
  const { submit, preview, service, request, snapshot } = await setup();
  const first = (await submit({ action: "confirm", ref: preview.ref })).settings!.schedules[0]!;
  const paused = (await submit({ action: "pause", id: first.id, revision: first.revision })).settings!.schedules[0]!;
  const edit = (await submit({ ...request, request: "Every weekday at 10am", replace: { id: paused.id, revision: paused.revision } })).preview!;
  const saved = (await submit({ action: "confirm", ref: edit.ref })).settings!.schedules[0]!;
  expect(saved).toMatchObject({ paused: true, next: null });
  const resumed = (await submit({ action: "resume", id: saved.id, revision: saved.revision })).settings!.schedules[0]!;
  expect(resumed.next).toBe(edit.next[0]);
  await service.tick(resumed.next!, () => true, "http://127.0.0.1:4828");
  expect(snapshot).not.toHaveBeenCalled();
  const row = (await service.settings()).schedules[0]!;
  expect(row.paused).toBe(true);
  expect((await submit({ action: "remove", id: row.id, revision: row.revision })).settings!.schedules).toEqual([]);
});

it("stops work on expiry and never replays an earlier occurrence after a clock rollback", async () => {
  const { submit, preview, service, snapshot, start } = await setup();
  await submit({ action: "confirm", ref: preview.ref });
  await service.tick(preview.next[0]!);
  await service.tick(start);
  await service.tick(preview.expires + 1);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect((await service.settings()).schedules[0]?.paused).toBe(true);
});

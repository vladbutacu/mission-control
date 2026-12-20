import { expect, onTestFinished } from "vitest";
import { startAdvisoryService } from "../../src/assistant/service/supervisor.ts";
import type { Observation, Page, SyncInput } from "../../src/assistant/service/google-batch.ts";
import { fixture, scope } from "./assistant-memory-storage.ts";

export const morning = Date.UTC(2027, 0, 4, 8, 5);
export const minute = 60_000;
const iso = (time: number) => new Date(time).toISOString();
const lease = { scope, epoch: 2 };
export const message = {
  kind: "message", change: "upsert", id: "order", revision: "3", observed: iso(morning),
  payload: { thread: "garden", received: iso(morning - 5 * minute), excerpt: "Your order will arrive on Thursday, 10 to 11." },
} as const;
export const visit = {
  kind: "occurrence", change: "upsert", id: "visit", revision: "confirmed", observed: iso(morning),
  payload: { title: "Eye exam", start: iso(Date.UTC(2027, 0, 7, 9)), end: iso(Date.UTC(2027, 0, 7, 9, 30)),
    timeZone: "Europe/Amsterdam", allDay: false },
} as const;
export const proposed = {
  lease, key: "garden", title: "Move the delivery", reason: "Your eye exam overlaps the new delivery window.",
  nextStep: "Ask for a Friday slot.", priority: "routine", expiresAt: morning + 24 * 60 * minute,
  mail: { id: message.id, revision: message.revision },
  event: { resource: "primary", id: visit.id, revision: visit.revision },
  draft: { recipient: "orders@example.invalid", body: "Could you deliver on Friday instead?" },
} as const;

export function observationBatch(resource: "primary" | "mailbox", items: Observation[], prior = 0, time = morning): SyncInput {
  const token = (n: number) => n.toString(16).padStart(64, "0");
  function page(cursor: number, rows: Observation[]): Page {
    return { ...(resource === "primary" && { calendar: resource }), ...(cursor && { checkpoint: token(cursor) }),
      result: { state: "complete", checkpoint: token(cursor + 1), through: iso(time), items: rows } };
  }
  return { ...lease, resource, advice: [], pages: [page(prior, items)],
    ...(!prior && { inventory: { horizon: "full", start: token(1), history: [page(1, [])] } }) };
}

export async function combinedReader() {
  const { options } = await fixture();
  async function launch(create = false, at = morning) {
    const service = await startAdvisoryService({ ...options, create, syntheticGoogle: true, followUps: { at, timer: true } });
    onTestFinished(() => service.stop());
    return service;
  }
  const worker = await launch(true);
  for (const [epoch, action] of (["gmail", "primary"] as const).entries()) {
    expect(await worker.changeSource({ scope, epoch, action })).toMatchObject({ epoch: epoch + 1 });
  }
  async function sync(input: SyncInput) {
    expect(await worker.syncGoogle(input, AbortSignal.timeout(3000))).toMatchObject({ state: "complete" });
  }
  return { worker, launch, sync, mail: observationBatch("mailbox", [message]), calendar: observationBatch("primary", [visit]) };
}

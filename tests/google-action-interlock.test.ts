import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { openPersonalStore, findSpace, visibleReceipt } from "../src/assistant/personal/store.ts";
import type { GoogleReceipt } from "../src/assistant/personal/contract.ts";

const account = "me@example.test";
const move = { account, calendarId: "private", event: "event1", start: "2027-01-12T14:30:00Z",
  end: "2027-01-12T14:45:00Z", version: "v1", intent: "move" };
const mail: GoogleReceipt = { kind: "mail", state: "unverified", at: 1, reply: {
  account, intent: "mail", bodyHash: "hash", target: { thread: "thread", message: "msg",
    to: "other@example.test", subject: "Re: Delivery", messageId: "<msg@example.test>" },
} };
const event: GoogleReceipt = { kind: "event", state: "unverified", at: 1, move };
const grants = ["calendar", "gmail"];

it.runIf(process.platform === "darwin")("preserves an uncertain move or reply across restart and competing actions", async () => {
  const root = await mkdtemp(join(tmpdir(), "google-receipts-"));
  await ensureHarnessRepository(root);
  let store = await openPersonalStore(root);
  try {
    const save = (receipt: GoogleReceipt, key: string) => store.receipt(grants, receipt, key, () => true);
    expect(await save(event, "move")).toBe(true);
    store.close();
    store = await openPersonalStore(root);
    expect(await save(mail, "mail")).toBe(false);
    expect(await save({ ...mail, state: "verified" }, "mail")).toBe(false);
    expect(findSpace(await store.read(), grants)?.receipt).toEqual(event);
    expect(await save({ ...event, state: "verified" }, "move")).toBe(true);
    expect(await save(mail, "mail")).toBe(true);
    expect(await save({ ...event, move: { ...move, event: "different" } }, "other")).toBe(false);
    expect(findSpace(await store.read(), grants)?.receipt).toEqual(mail);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("recovers a move when other sources change and hides it without its grant", async () => {
  const root = await mkdtemp(join(tmpdir(), "google-scope-"));
  await ensureHarnessRepository(root);
  const store = await openPersonalStore(root);
  try {
    const source = { providerId: "google-calendar" as const, email: account, subject: "person", grant: "calendar",
      calendars: [{ id: "private", label: "Private", primary: false }] };
    const rotated = { ...source, grant: "new", calendars: [...source.calendars, { id: "extra", label: "Extra", primary: false }] };
    expect(await store.receipt(["calendar"], event, "move", () => true, [source])).toBe(true);
    expect(visibleReceipt(await store.read(), ["new"], [rotated])).toEqual(event);
    expect(visibleReceipt(await store.read(), ["new"], [{ ...rotated, calendars: [] }])).toBeUndefined();
    expect(visibleReceipt(await store.read(), ["new"], [{ ...rotated, subject: "other" }])).toBeUndefined();
    expect(visibleReceipt(await store.read(), ["gmail"])).toBeUndefined();
    expect(visibleReceipt(await store.read(), grants, [source])).toEqual(event);
    expect(await store.receipt(grants, mail, "mail", () => true, [source])).toBe(false);
    expect(await store.receipt(["new"], { ...event, state: "verified" }, "move", () => true, [rotated])).toBe(true);
    expect(visibleReceipt(await store.read(), ["calendar"])?.state).not.toBe("unverified");
    expect(visibleReceipt(await store.read(), ["new"])?.state).toBe("verified");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

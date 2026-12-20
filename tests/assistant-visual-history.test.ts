import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openSampleHistory } from "../src/assistant/service/sample-history.ts";
import * as catalog from "../src/shared/assistant-visual.ts";
import type { ActivitySurface } from "../src/shared/assistant-visual.ts";

const scope = { owner: "owner", account: "test", generation: 1 };
const allowed = () => true;
const visual: ActivitySurface = {
  version: "1.0", createSurface: { surfaceId: randomUUID(), catalogId: "urn:mission-control:sam:activity:1",
    components: [{ id: "root", component: "BarChart", xAxis: 0, yAxis: 1, labels: "weekday", orientation: "vertical",
      series: { title: "Messages received", columns: [{ label: "Date", kind: "date" },
        { label: "Messages", kind: "number", unit: "messages" }],
        rows: [["2027-01-04", 0], ["2027-01-05", 3]], coverage: ["complete", "partial"],
        caption: "Through 12:30 UTC on January 5" } }],
  },
};
const activity = { text: "Show my mail", answer: "Three messages so far.", activity: true as const, visual };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sam-visual-"));
  let store = await openSampleHistory(root, scope);
  onTestFinished(async () => { await store.close(); await rm(root, { force: true, recursive: true }); });
  const read = (access?: string) => store.chats.read(undefined, access);
  await read("original");
  async function send(turn: { text: string; answer: string; activity?: true; visual?: ActivitySurface }, edit?: string) {
    const current = await read();
    const pending = await store.chats.begin({ ...current, ...(edit && { edit }) }, turn.text, allowed);
    const saved = { ...turn, id: randomUUID(), sentAt: Date.now(), answeredAt: Date.now() };
    expect(await store.chats.append(pending!, saved, allowed)).toBeTypeOf("number");
    return saved;
  }
  async function restart() {
    await store.close();
    store = await openSampleHistory(root, scope);
    return read();
  }
  return { send, read, restart, get chats() { return store.chats; }, sample: () => store.read() };
}

it("restores the original validated snapshot on its exchange after restart", async () => {
  const { send, restart } = await fixture();
  const saved = await send(activity);
  expect((await restart()).turns).toEqual([saved]);
});

it("keeps the snapshot on its own branch and conversation, and deletes every version together", async () => {
  const state = await fixture();
  const saved = await state.send(activity);
  const original = await state.read();
  const revised = await state.send({ text: "Plain revision", answer: "Plain reply" }, saved.id);
  const branch = await state.read();
  expect(branch.turns).toEqual([{ ...revised, versions: [saved.id, revised.id] }]);
  await state.chats.edit({ ...branch, action: "version", target: saved.id }, allowed);
  const restored = await state.restart();
  expect(restored.turns).toEqual([{ ...saved, versions: [saved.id, revised.id] }]);
  const next = await state.chats.edit({ ...restored, action: "new" }, allowed);
  await state.send({ text: "Other", answer: "Other reply" });
  const other = await state.read();
  expect(other.id).toBe(next);
  expect(JSON.stringify(other)).not.toContain(visual.createSurface.surfaceId);
  await state.chats.edit({ ...other, action: "select", target: original.id }, allowed);
  const selected = await state.read();
  expect(selected.turns[0]?.visual).toEqual(visual);
  const deleted = await state.chats.edit({ ...selected, action: "delete", target: selected.id,
    targetRevision: selected.revision, targetDraftRevision: selected.draftRevision }, allowed);
  expect(deleted).toBe(other.id);
  expect((await state.restart()).conversations).toEqual([expect.objectContaining({ id: other.id })]);
  expect(await state.chats.edit({ ...other, action: "select", target: original.id }, allowed)).toBeUndefined();
});

it("suppresses revoked snapshots, summaries and follow-ups without suppressing unrelated later history", async () => {
  const state = await fixture();
  const earlier = await state.send({ text: "Earlier", answer: "Unrelated" });
  await state.send(activity);
  await state.send({ text: "Details", answer: "Sensitive explanation" });
  const changed = await state.read("replacement");
  expect(changed.turns).toEqual([{ ...earlier, editable: false }]);
  expect(changed.contextStart).toBe(1);
  expect(JSON.stringify(await state.sample())).not.toMatch(/Three messages|Sensitive explanation/);
  const clean = await state.send({ text: "Independent", answer: "New topic" });
  const textOnly = await state.send({ text: "Another count", answer: "Private summary", activity: true });
  const fresh = await state.restart();
  expect(fresh.turns.slice(fresh.contextStart)).toEqual([clean, textOnly]);
  const again = await state.read("another");
  expect(again.turns).toEqual([{ ...earlier, editable: false }, { ...clean, editable: false }]);
  expect(again.contextStart).toBe(2);
});

it("retains the answer when the surface is invalid and still protects it after revocation", async () => {
  const state = await fixture();
  const invalid = structuredClone(visual);
  Object.assign(invalid.createSurface, { catalogId: "https://example.invalid/untrusted" });
  await state.send({ ...activity, visual: invalid });
  const saved = await state.restart();
  expect(saved.turns[0]).toMatchObject({ answer: activity.answer, activity: true });
  expect(saved.turns[0]).not.toHaveProperty("visual");
  expect((await state.read("replacement")).turns).toEqual([]);
});

it("revalidates stored surfaces and preserves answer text when the catalog no longer accepts one", async () => {
  const state = await fixture();
  await state.send(activity);
  const validator = vi.spyOn(catalog, "activityComponent").mockReturnValueOnce(undefined);
  try {
    const { turns } = await state.restart();
    expect(validator).toHaveBeenCalledWith(visual);
    expect(turns[0]).toMatchObject({ answer: activity.answer, activity: true });
    expect(turns[0]).not.toHaveProperty("visual");
  } finally { validator.mockRestore(); }
});

it("keeps an independent chart across grant rotation and hides a chart that follows protected data", async () => {
  const state = await fixture();
  const chart = { text: "Plot these example numbers", answer: "A sample trend.", visual };
  const saved = await state.send(chart);
  const plain = await state.send({ text: "Describe it", answer: "An increase." });
  await state.send({ text: "Count mail", answer: "Private summary", activity: true });
  await state.send(chart);
  await state.send({ text: "Explain", answer: "Private follow-up" });
  expect((await state.restart()).turns).toHaveLength(5);
  const rotated = await state.read("replacement");
  expect(rotated.turns).toEqual([{ ...saved, editable: false }, { ...plain, editable: false }]);
  expect(rotated.contextStart).toBe(2);
  expect((await state.restart()).turns).toEqual(rotated.turns);
});

it("protects the source answer used by a later chart without concealing independent earlier messages", async () => {
  const state = await fixture();
  const earlier = await state.send({ text: "Hello", answer: "Hi." });
  const result = { text: "What arrived?", answer: "Three parcels.", sourceRead: true as const };
  await state.send(result);
  await state.send({ text: "Show that comparison", answer: "Three deliveries.", visual });
  await state.send({ text: "More?", answer: "They arrived at noon." });
  const changed = await state.read("changed");
  expect(changed.turns).toEqual([{ ...earlier, editable: false }]);
  expect(changed.contextStart).toBe(1);
});

import { expect, it, vi } from "vitest";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";
import type { PersonalRecord } from "../src/assistant/personal/contract.ts";

const organize = vi.hoisted(() => vi.fn());
vi.mock("../src/assistant/personal/memory-organizer.ts", () => ({ organizeMemory: organize }));

it("organizes only after confirmation, persists links and lets the user remove them without deleting the fact", async () => {
  const fact = "Iris works at Juniper";
  const script = [tool("propose_memory", { kind: "fact", text: fact })];
  const { enter } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  await post("chat", { text: "Remember " + fact }, auth);
  const review = await read();
  expect(review.records).toEqual([]);
  expect(organize).not.toHaveBeenCalled();
  const link = { subject: { id: "i", name: "Iris" }, relation: "works at", object: { id: "j", name: "Juniper" } };
  organize.mockImplementation(async ([row]: PersonalRecord[]) => new Map([[row!.ref, [link]]]));
  const act = async (action: string, ref: string) =>
    (await post("personal/" + action, undefined, { ...auth, "X-Target": ref })).status;
  expect(await act("confirm", review.proposal.ref)).toBe(204);
  await vi.waitFor(async () => expect((await read()).records[0]?.links).toEqual([link]), { timeout: 3500 });
  const { ref, linkVersion } = (await read()).records[0];
  const unlink = (body: string) => post("personal/unlink", { body }, { ...auth, "X-Target": ref });
  expect(await act("unlink", ref)).toBe(409);
  const other = await enter();
  const view = async () => (await (await other("inbox")).json()).personal;
  const second = headers((await view()).context);
  script.push(tool("read_memory", { query: "Iris" }), tool("propose_memory_link", {
    action: "add", ref, subject: "i", object: "j", relation: "employed by",
  }));
  expect((await other("chat", { text: "Add another relation" }, second)).status).toBe(204);
  const target = (await view()).proposal.ref;
  expect((await other("personal/confirm", undefined, { ...second, "X-Target": target })).status).toBe(204);
  expect((await unlink(linkVersion)).status).toBe(409);
  const updated = (await read()).records[0];
  expect(updated.links).toEqual([link, { ...link, relation: "employed by" }]);
  expect((await unlink(updated.linkVersion)).status).toBe(204);
  expect((await read()).records).toMatchObject([{ text: fact, links: [] }]);
  expect(await act("unlink", ref)).toBe(409);
  expect(await act("forget", ref)).toBe(204);
  expect((await read()).records).toEqual([]);
});

it("isolates expired instructions until the user confirms they are still current", async () => {
  const fact = "Use the temporary building pass through May 2020";
  organize.mockImplementation(async ([row]: PersonalRecord[], _infer, _signal, _window, review) => {
    review.set(row!.ref, { review: "expired" });
    return new Map([[row!.ref, []]]);
  });
  const { enter } = await setup(undefined, [tool("propose_memory", { kind: "fact", text: fact })]);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  await post("chat", { text: "Remember " + fact }, auth);
  const review = await read();
  const act = async (action: string, ref: string) =>
    (await post("personal/" + action, undefined, { ...auth, "X-Target": ref })).status;
  expect(await act("confirm", review.proposal.ref)).toBe(204);
  await vi.waitFor(async () => expect((await read()).records[0]?.review).toBe("expired"), { timeout: 3500 });
  const { ref } = (await read()).records[0];
  expect(await act("keep", ref)).toBe(204);
  const kept = (await read()).records[0];
  expect(kept.text).toBe(fact);
  expect(kept.review).toBeUndefined();
  expect(kept.nextCheck).toBeGreaterThan(Date.now());
});

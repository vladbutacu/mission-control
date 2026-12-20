import { expect, it, vi } from "vitest";
import { setup, tool } from "./fixtures/assistant-personal.ts";

async function chat(script: object[] = []) {
  const { requests, enter } = await setup(undefined, script);
  const post = await enter();
  const inbox = async () => (await post("inbox")).json();
  const headers = { "X-Sam-Context": (await inbox()).personal.context };
  const send = async (text: string, edit?: string) => {
    expect((await post("chat", { text }, { ...headers, ...(edit && { "X-Edit-Id": edit }) })).status).toBe(204);
    return (await inbox()).chat;
  };
  const select = async ({ id, revision }: { id: string; revision: number }, target: string) => {
    expect((await post("chat/version", { id, revision, target }, headers)).status).toBe(204);
    return (await inbox()).chat;
  };
  return { requests, enter, post, inbox, headers, send, select };
}

it("edits only the selected prefix and restores nested continuations after reopening", async () => {
  const { send, select, enter, requests, post, headers, inbox } = await chat([{ role: "assistant", content: "First answer" }, { role: "assistant", content: "Old answer canary" }]);
  await send("First message");
  const original = (await send("Old request")).turns[1].id;
  const { id, revision, draftRevision } = await send("Later turn");
  expect((await post("chat/draft", { id, revision, draftRevision, draft: "Revision", position: 2 }, headers)).status).toBe(204);
  await inbox();
  const revised = await send("Revision", original);
  expect(JSON.stringify(requests.at(-1))).not.toMatch(/Old request|Old answer canary|Later turn/);
  expect(JSON.stringify(requests.at(-1))).toContain("First answer");
  const alternative = revised.turns[1].id;
  expect(revised).toMatchObject({ id, draft: "Revision", turns: [{ text: "First message" },
    { text: "Revision", versions: [original, alternative] }] });
  expect(revised.conversations).toHaveLength(1);
  const followup = (await send("Follow up")).turns[2].id;
  const nested = await send("Updated follow up", followup);
  const previous = await select(nested, original);
  expect(previous.turns[2].text).toBe("Later turn");
  await select(previous, alternative);
  const reopened = await enter();
  expect((await (await reopened("inbox")).json()).chat.turns).toEqual(nested.turns);
});

it("rejects confirmations after rewinding, even if the original is restored", async () => {
  const { send, select, post, inbox, headers } = await chat([tool("propose_memory", { kind: "fact", text: "Blue notebook" })]);
  const original = (await send("Remember my blue notebook")).turns[0].id;
  const ref = (await inbox()).personal.proposal.ref;
  const revision = await send("Never mind", original);
  await select(revision, original);
  expect((await post("personal/confirm", undefined, { ...headers, "X-Target": ref })).status).toBe(409);
  expect((await inbox()).personal.records).toEqual([]);
});

it("rejects a late edit, replay and inactive target after another window changes version", async () => {
  let release!: (message: object) => void;
  const script: object[] = [];
  const { send, select, post, enter, inbox, headers, requests } = await chat(script);
  const original = (await send("Original")).turns[0].id;
  const revised = await send("Replacement", original);
  const other = await enter();
  await other("inbox");
  const edit = { ...headers, "X-Edit-Id": revised.turns[0].id };
  script.push(new Promise<object>(resolve => { release = resolve; }));
  const pending = other("chat", { text: "Late" }, edit);
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  const restored = await select(revised, original);
  release({ role: "assistant", content: "Late response" });
  expect((await pending).status).toBe(409);
  expect((await other("chat", { text: "Replay" }, edit)).status).toBe(409);
  expect((await post("chat", { text: "Hidden" }, edit)).status).toBe(409);
  expect((await inbox()).chat).toEqual(restored);
  expect(requests).toHaveLength(3);
});

it.each(["older", "edit", "failure"])("invalidates earlier requests when accepting an edit (%s finishes first)", async order => {
  const script: object[] = [];
  const { send, post, enter, inbox, headers, requests } = await chat(script);
  const original = await send("Original");
  const other = await enter();
  await other("inbox");
  let older!: (value: object) => void;
  let edit!: (value: object) => void;
  script.push(new Promise(resolve => { older = resolve; }), new Promise(resolve => { edit = resolve; }));
  const pending = other("chat", { text: "Earlier request" }, headers);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  const target = original.turns[0].id;
  const revised = post("chat", { text: "Revised" }, { ...headers, "X-Edit-Id": target });
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  const answer = { role: "assistant", content: "Answer" };
  if (order === "older") {
    older(answer);
    await pending;
  }
  edit(order === "failure" ? { role: "assistant", content: "" } : answer);
  const result = await revised;
  older(answer);
  expect((await pending).status).toBe(409);
  if (order === "failure") {
    expect(result.ok).toBe(false);
    expect((await inbox()).chat).toEqual(original);
    await send("Revised", target);
  } else expect(result.status).toBe(204);
  expect((await inbox()).chat.turns).toMatchObject([{ text: "Revised" }]);
});

import { expect, it, vi } from "vitest";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";

const reply = (content: string) => ({ role: "assistant", content });

it("queues another chat, rejoins on reload and writes each answer only to its own conversation", async () => {
  let release!: (value: object) => void;
  const { enter, requests } = await setup(undefined, [new Promise(resolve => { release = resolve; }), reply("Answer B")]);
  const post = await enter();
  const inbox = async () => (await post("inbox")).json();
  const { chat: a, personal } = await inbox();
  const auth = { ...headers(personal.context), Prefer: "respond-async" };
  const submit = post("chat", { text: "Question A" }, auth);
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect((await inbox()).chat.progress).toMatchObject({ status: "thinking", text: "Question A" });
    expect((await submit).status).toBe(202);
    expect((await post("chat/new", { id: a.id, revision: a.revision }, auth)).status).toBe(204);
    const b = (await inbox()).chat;
    expect(b.id).not.toBe(a.id);
    expect((await post("chat", { text: "Question B" }, auth)).status).toBe(202);
    expect((await post("chat", { text: "Question B" }, auth)).status).toBe(409);
    await post("lock");
    const reload = await enter();
    const read = async () => (await (await reload("inbox")).json()).chat;
    const queued = await read();
    expect(queued).toMatchObject({ id: b.id, progress: { status: "queued", text: "Question B" } });
    expect(queued.conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, status: "thinking" }), expect.objectContaining({ id: b.id, status: "queued" }),
    ]));
    expect(JSON.stringify(queued)).not.toContain("Question A");
    expect(requests).toHaveLength(1);
    release(reply("Answer A"));
    await vi.waitFor(async () => expect(await read()).toMatchObject({
      id: b.id, progress: { status: "completed" }, turns: [{ text: "Question B", answer: "Answer B" }],
    }));
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).not.toContain("Question A");
    const another = await enter();
    expect((await (await another("inbox", undefined, { "X-Chat-Id": a.id })).json()).chat.turns)
      .toMatchObject([{ text: "Question A", answer: "Answer A" }]);
  } finally { release(reply("Answer A")); await submit; }
});

it("discards deleted work before sending its contents to inference", async () => {
  let release!: (value: object) => void;
  const { enter, requests } = await setup(undefined, [new Promise(resolve => { release = resolve; })]);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).chat;
  const { chat: a, personal } = await (await post("inbox")).json();
  const auth = { ...headers(personal.context), Prefer: "respond-async" };
  try {
    expect((await post("chat", { text: "First" }, auth)).status).toBe(202);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect((await post("chat/new", { id: a.id, revision: a.revision }, auth)).status).toBe(204);
    const b = await read();
    expect((await post("chat", { text: "Delete before dispatch" }, auth)).status).toBe(202);
    expect((await post("chat/delete", { id: b.id, revision: b.revision, target: b.id,
      targetRevision: b.revision, targetDraftRevision: b.draftRevision }, auth)).status).toBe(204);
    release(reply("Answer"));
    await vi.waitFor(async () => expect((await read()).conversations).toMatchObject([{ id: a.id, status: "completed" }]));
    expect(requests).toHaveLength(1);
  } finally { release(reply("Answer")); }
});

it("keeps a failed question separate from the next draft and releases the queue", async () => {
  const { enter } = await setup(undefined, [reply(""), reply("Recovered")]);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).chat;
  const { chat, personal } = await (await post("inbox")).json();
  const auth = { ...headers(personal.context), Prefer: "respond-async" };
  expect((await post("chat", { text: "Try me" }, auth)).status).toBe(202);
  await vi.waitFor(async () => expect(await read()).toMatchObject({ turns: [], progress: { status: "failed", text: "Try me" } }));
  expect((await post("chat/draft", { id: chat.id, revision: chat.revision, draft: "Keep me", position: -1,
    draftRevision: chat.draftRevision }, auth)).status).toBe(204);
  await read();
  expect((await post("chat", { text: "Try me" }, auth)).status).toBe(202);
  await vi.waitFor(async () => expect(await read()).toMatchObject({
    progress: { status: "completed" }, turns: [{ answer: "Recovered" }], draft: "Keep me",
  }));
});

it("keeps a proposal with its chat and lets a separate reply finish during confirmation", async () => {
  let release!: (value: object) => void;
  const script = [tool("propose_memory", { kind: "fact", text: "Blue notebook" }), reply("Please confirm"),
    new Promise(resolve => { release = resolve; })];
  const { enter, requests } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = { ...headers((await read()).personal.context), Prefer: "respond-async" };
  try {
    expect((await post("chat", { text: "Remember the notebook" }, auth)).status).toBe(202);
    await vi.waitFor(async () => expect((await read()).personal.proposal).toBeTruthy());
    const { chat: a, personal } = await read();
    expect((await post("chat/new", { id: a.id, revision: a.revision }, auth)).status).toBe(204);
    const { chat: b, personal: other } = await read();
    expect(other.proposal).toBeUndefined();
    expect((await post("chat", { text: "Independent request" }, auth)).status).toBe(202);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect((await post("chat/select", { id: b.id, revision: b.revision, target: a.id }, auth)).status).toBe(204);
    expect((await read()).personal.proposal).toEqual(personal.proposal);
    expect((await post("personal/confirm", undefined, { ...auth, "X-Target": personal.proposal.ref })).status).toBe(204);
    release(reply("Second reply"));
    await vi.waitFor(async () => expect((await read()).chat.conversations).toContainEqual(
      expect.objectContaining({ id: b.id, status: "completed" })));
  } finally { release(reply("Second reply")); }
});

it("rejoins a pending review after reload, requires the new review and consumes it once", async () => {
  let release!: (value: object) => void;
  const { enter, requests } = await setup(undefined, [new Promise(resolve => { release = resolve; }), reply("Please confirm")]);
  const post = await enter();
  const { chat, personal } = await (await post("inbox")).json();
  const auth = { ...headers(personal.context), Prefer: "respond-async" };
  const proposal = tool("propose_memory", { kind: "preference", text: "Prefer the train" });
  try {
    expect((await post("chat", { text: "Remember my train preference" }, auth)).status).toBe(202);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const next = await enter();
    await next("inbox", undefined, { "X-Chat-Id": chat.id });
    release(proposal);
    const read = async () => (await (await next("inbox")).json()).personal;
    await vi.waitFor(async () => expect((await read()).proposal?.text).toBe("Prefer the train"));
    const first = (await (await post("inbox")).json()).personal.proposal.ref;
    const second = (await read()).proposal.ref;
    expect(first).not.toBe(second);
    expect((await next("personal/confirm", undefined, { ...auth, "X-Target": first })).status).toBe(409);
    expect((await next("personal/confirm", undefined, { ...auth, "X-Target": second })).status).toBe(204);
    expect((await post("personal/confirm", undefined, { ...auth, "X-Target": first })).status).toBe(409);
    expect((await read()).records).toHaveLength(1);
  } finally { release(proposal); }
});

it.each(["", "Submitted"])("separates the sent question from a later scroll or identical draft (%s)", async nextDraft => {
  let release!: (value: object) => void;
  const { enter } = await setup(undefined, [new Promise(resolve => { release = resolve; })]);
  const post = await enter();
  const { chat, personal } = await (await post("inbox")).json();
  const auth = { ...headers(personal.context), Prefer: "respond-async" };
  const read = async () => (await (await post("inbox")).json()).chat;
  const draft = { id: chat.id, revision: chat.revision, draft: "Submitted", draftRevision: 0, position: -1 };
  try {
    expect((await post("chat/draft", draft, auth)).status).toBe(204);
    await read();
    expect((await post("chat", { text: draft.draft }, auth)).status).toBe(202);
    const during = await read();
    expect(during.draft).toBe("");
    expect((await post("chat/draft", { ...draft, draft: nextDraft || during.draft,
      position: 15, draftRevision: during.draftRevision }, auth)).status).toBe(204);
    expect((await read()).draft).toBe(nextDraft);
    release(reply("Answer"));
    await vi.waitFor(async () => expect(await read()).toMatchObject({ progress: { status: "completed" }, draft: nextDraft }));
  } finally { release(reply("Answer")); }
});

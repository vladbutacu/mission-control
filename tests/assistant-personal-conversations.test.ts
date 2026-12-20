import { expect, it, vi } from "vitest";
import { setup } from "./fixtures/assistant-personal.ts";

it("keeps appointment inference separate from project messages and drafts", async () => {
  const { requests, enter } = await setup();
  const post = await enter();
  const inbox = async () => (await post("inbox")).json();
  const initial = await inbox();
  const headers = { "X-Sam-Context": initial.personal.context };
  expect((await post("chat", { text: "Project canary" }, headers)).status).toBe(204);
  const { chat } = await inbox();
  const current = { id: chat.id, revision: chat.revision };
  expect((await post("chat/draft", { ...current, draft: "Secret draft", position: 11, draftRevision: chat.draftRevision }, headers)).status).toBe(204);
  expect((await post("chat/new", current, headers)).status).toBe(204);
  const next = (await inbox()).chat;
  expect(next.id).not.toBe(chat.id);
  expect(next.turns).toEqual([]);
  expect(next.conversations[0]).toMatchObject({ hasDraft: true });
  expect((await post("chat", { text: "Appointments" }, headers)).status).toBe(204);
  expect(JSON.stringify(requests.at(-1))).not.toMatch(/Project canary|Secret draft/);
  const other = (await inbox()).chat;
  expect((await post("chat/select", { id: other.id, revision: other.revision, target: chat.id }, headers)).status).toBe(204);
  expect((await inbox()).chat).toMatchObject({ ...current, draft: "Secret draft", position: 11 });
});

it("keeps a late answer in the originating chat and rejects a stale window's draft and send", async () => {
  let answer!: (value: object) => void;
  const delayed = new Promise<object>(resolve => { answer = resolve; });
  const { requests, enter } = await setup(undefined, [delayed]);
  const post = await enter();
  const second = await enter();
  const inbox = async () => (await post("inbox")).json();
  const { personal, chat } = await inbox();
  const headers = { "X-Sam-Context": personal.context };
  const current = { id: chat.id, revision: chat.revision };
  const draft = { ...current, draft: "First message", position: -1, draftRevision: 0 };
  await second("inbox");
  expect((await post("chat/draft", draft, headers)).status).toBe(204);
  expect((await second("chat/draft", { ...draft, draft: "Stale" }, headers)).status).toBe(409);
  expect((await second("chat", { text: "Stale" }, headers)).status).toBe(409);
  expect(requests).toEqual([]);
  const pending = post("chat", { text: draft.draft }, { ...headers, "X-Draft-Revision": "1" });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect((await second("chat/draft", { ...draft, draft: "", draftRevision: 1 }, headers)).status).toBe(204);
  expect((await post("chat/new", current, headers)).status).toBe(204);
  const next = (await inbox()).chat;
  expect(next.id).not.toBe(chat.id);
  expect(next.conversations).toMatchObject([{ id: chat.id, title: "Untitled chat" }]);
  answer({ role: "assistant", content: "Delayed answer" });
  expect((await pending).status).toBe(204);
  expect((await inbox()).chat).toMatchObject({ id: next.id, turns: [] });
  const original = (await (await second("inbox")).json()).chat;
  expect(original).toMatchObject({ id: chat.id, draft: "", turns: [{
    id: expect.any(String), sentAt: expect.any(Number), answeredAt: expect.any(Number), text: draft.draft, answer: "Delayed answer",
  }] });
  expect(original.turns[0].answeredAt).toBeGreaterThan(original.turns[0].sentAt);
  const renewed = await enter();
  const reopened = await (await renewed("inbox", undefined, { "X-Chat-Id": chat.id })).json();
  expect(reopened.chat.turns).toEqual(original.turns);
  const target = { target: original.id, targetRevision: original.revision, targetDraftRevision: original.draftRevision };
  const active = { id: next.id, revision: next.revision };
  expect((await post("chat/rename", { ...active, ...target, title: "New title" }, headers)).status).toBe(204);
  expect((await post("chat/delete", { ...active, ...target }, headers)).status).toBe(409);
  const renamed = (await inbox()).chat.conversations[0];
  expect(renamed.title).toBe("New title");
  expect((await post("chat/delete", { ...active, ...target, targetRevision: renamed.revision }, headers)).status).toBe(204);
  expect((await inbox()).chat).toMatchObject({ id: next.id, conversations: [] });
  expect((await second("chat", { text: "Deleted" }, headers)).status).toBe(409);
  expect(requests).toHaveLength(1);
});

it("accepts a final edit after its pending save but never after a different draft", async () => {
  const { enter } = await setup();
  const post = await enter();
  const { chat, personal } = await (await post("inbox")).json();
  const headers = { "X-Sam-Context": personal.context };
  const first = { id: chat.id, revision: chat.revision, draft: "One", position: -1, draftRevision: 0 };
  const latest = { ...first, draft: "Two", pendingDraft: "One" };
  expect((await post("chat/draft", first, headers)).status).toBe(204);
  expect((await post("chat/draft", { ...latest, pendingDraft: "Other" }, headers)).status).toBe(409);
  expect((await post("chat/draft", latest, headers)).status).toBe(204);
  expect((await post("chat/draft", first, headers)).status).toBe(409);
  expect((await (await post("inbox")).json()).chat.draft).toBe("Two");
});

it("preserves the next draft when retrying an earlier message", async () => {
  const { enter } = await setup();
  const post = await enter();
  const { chat, personal } = await (await post("inbox")).json();
  const headers = { "X-Sam-Context": personal.context };
  const draft = { id: chat.id, revision: chat.revision, draft: "A new thought", position: -1, draftRevision: chat.draftRevision };
  expect((await post("chat/draft", draft, headers)).status).toBe(204);
  expect((await post("chat", { text: "Retry the original" }, { ...headers, "X-Draft-Revision": "1" })).status).toBe(204);
  const reopened = await enter();
  expect((await (await reopened("inbox")).json()).chat).toMatchObject({
    draft: draft.draft, turns: [{ text: "Retry the original" }],
  });
});

it("keeps a later draft safe from a stale deletion and a pending clear-all confirmation", async () => {
  const { enter } = await setup();
  const post = await enter();
  const other = await enter();
  const initial = await (await post("inbox")).json();
  const headers = { "X-Sam-Context": initial.personal.context };
  expect((await post("chat", { text: "Planning" }, headers)).status).toBe(204);
  const { chat } = await (await post("inbox")).json();
  await other("inbox");
  const active = { id: chat.id, revision: chat.revision };
  const preview = await post("chat/clear/preview", undefined, { ...headers, "X-Revision": String(chat.revision) });
  const { review } = await preview.json();
  const draft = { ...active, draft: "Newer writing", position: -1, draftRevision: chat.draftRevision };
  expect((await other("chat/draft", draft, headers)).status).toBe(204);
  const remove = { ...active, target: chat.id, targetRevision: chat.revision, targetDraftRevision: chat.draftRevision };
  expect.soft((await post("chat/delete", remove, headers)).status).toBe(409);
  expect((await post("chat/clear/confirm", undefined, { ...headers, "X-Review": review })).status).toBe(409);
  expect((await (await post("inbox")).json()).chat.draft).toBe("Newer writing");
});

it("keeps a pending first message separate from New chat and accepts a rename before the answer", async () => {
  let resolve!: (value: object) => void;
  const { requests, enter } = await setup(undefined, [new Promise<object>(done => { resolve = done; })]);
  const post = await enter();
  const inbox = async () => (await (await post("inbox")).json()).chat;
  const { chat, personal } = await (await post("inbox")).json();
  const headers = { "X-Sam-Context": personal.context };
  const origin = { id: chat.id, revision: chat.revision };
  const response = post("chat", { text: "A first message" }, headers);
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect((await post("chat/new", origin, headers)).status).toBe(204);
    const active = await inbox();
    expect.soft(active.id).not.toBe(chat.id);
    expect((await post("chat/rename", {
      id: active.id, revision: active.revision, target: chat.id, targetRevision: chat.revision, title: "Work"
    }, headers)).status).toBe(204);
  } finally { resolve({ role: "assistant", content: "An answer.\n<chat-title>Model title</chat-title>" }); }
  expect((await response).status).toBe(204);
  const active = await inbox();
  expect(active.turns).toEqual([]);
  await post("chat/select", { id: active.id, revision: active.revision, target: chat.id }, headers);
  expect(await inbox()).toMatchObject({ title: "Work", turns: [{ answer: "An answer." }] });
});

it("names an emerging topic in the answer turn without exposing metadata or overwriting a rename", async () => {
  const script = ["Hi!", "Look at the noon train.\n<chat-title>Antwerp rail options</chat-title>",
    "At noon.\n<chat-title>Train times</chat-title>"].map(content => ({ role: "assistant", content }));
  const { requests, enter } = await setup(undefined, script);
  const post = await enter();
  const inbox = async () => (await post("inbox")).json();
  const { personal } = await inbox();
  const headers = { "X-Sam-Context": personal.context };
  expect((await post("chat", { text: "hey" }, headers)).status).toBe(204);
  expect((await inbox()).chat.title).toBe("Untitled chat");
  expect((await post("chat", { text: "How do I get to Antwerp?" }, headers)).status).toBe(204);
  const { chat } = await inbox();
  expect(chat.title).toBe("Antwerp rail options");
  expect(chat.turns[1].answer).toBe("Look at the noon train.");
  expect(chat.conversations[0].preview).toBe("How do I get to Antwerp?");
  expect(JSON.stringify(requests[1])).toContain("<chat-title>");
  expect((await post("chat/rename", { id: chat.id, revision: chat.revision, target: chat.id,
    targetRevision: chat.revision, title: "Weekend" }, headers)).status).toBe(204);
  await inbox();
  expect((await post("chat", { text: "When?" }, headers)).status).toBe(204);
  const final = (await inbox()).chat;
  expect(final.title).toBe("Weekend");
  expect(final.turns[2].answer).toBe("At noon.");
  expect(requests).toHaveLength(3);
});

it("keeps a generated name stable and stops requesting a title on follow-ups", async () => {
  const script = ["Done.\n<chat-title>Project launch</chat-title>", "Yes.\n<chat-title>Dates</chat-title>"]
    .map(content => ({ role: "assistant", content }));
  const { requests, enter } = await setup(undefined, script);
  const post = await enter();
  const inbox = async () => (await post("inbox")).json();
  const headers = { "X-Sam-Context": (await inbox()).personal.context };
  expect((await post("chat", { text: "Plan the release" }, headers)).status).toBe(204);
  expect((await inbox()).chat.title).toBe("Project launch");
  expect((await post("chat", { text: "Can we do Friday?" }, headers)).status).toBe(204);
  expect((await inbox()).chat.title).toBe("Project launch");
  expect(JSON.stringify(requests[1])).not.toContain("<chat-title>");
});

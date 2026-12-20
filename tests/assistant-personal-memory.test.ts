import { expect, it } from "vitest";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";

it("retrieves a preference from a different conversation and only replaces it after review", async () => {
  const script: object[] = [tool("propose_memory", { kind: "preference", text: "Prefer morning trains" })];
  const { enter, requests } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const { chat, personal } = await read();
  const auth = headers(personal.context);
  const ask = async (text: string) => {
    expect((await post("chat", { text }, auth)).status).toBe(204);
    return read();
  };
  const confirm = async (ref: string) => {
    expect((await post("personal/confirm", undefined, { ...auth, "X-Target": ref })).status).toBe(204);
    return read();
  };
  const first = await ask("Remember that I prefer morning trains");
  expect(first.personal.proposal?.kind).toBe("preference");
  expect(first.personal.records).toEqual([]);
  const saved = await confirm(first.personal.proposal.ref);
  const [record] = saved.personal.records;
  expect(record).toMatchObject({ chatId: chat.id, kind: "preference" });
  script.push(tool("propose_memory", { kind: "fact", text: "Blue notebook" }));
  await confirm((await ask("Remember my blue notebook")).personal.proposal.ref);
  const current = (await read()).chat;
  expect((await post("chat/new", { id: current.id, revision: current.revision }, auth)).status).toBe(204);
  await read();
  script.push(tool("read_memory", { query: "TRAINS", kind: "preference" }));
  const firstRequest = requests.length;
  const recalled = await ask("Which train should I take?");
  expect(requests[firstRequest]).toMatchObject({ body: { messages: [
    { role: "system", content: expect.stringMatching(/No external accounts are connected.*saved memory is available.*read_memory before answering.*name alone/i) },
    { role: "user", content: "Which train should I take?" },
  ] } });
  expect(JSON.stringify(requests.at(-1))).toContain("Prefer morning trains");
  expect(JSON.stringify(requests.at(-1))).not.toContain("Blue notebook");
  expect(recalled.chat.turns[0].memoryRefs).toEqual([record.ref]);
  const replacement = { kind: "preference", text: "Prefer evening trains", replace: record.ref };
  script.push(tool("read_memory", {}), tool("propose_memory", replacement));
  const pending = await ask("Change my train preference to evenings");
  expect(pending.personal.proposal).toMatchObject({ ...replacement, previous: record.text, previousKind: "preference" });
  expect(pending.personal.records).toContainEqual(record);
  const result = await confirm(pending.personal.proposal.ref);
  expect(result.personal.records).toHaveLength(2);
  const changed = result.personal.records.find((row: {kind: string}) => row.kind === "preference");
  expect(changed).toMatchObject({ chatId: chat.id, origin: "correction", text: replacement.text,
    history: [{ text: record.text, kind: record.kind, at: record.at }] });
  expect(changed.ref).not.toBe(record.ref);
  script.push(tool("read_memory", {}));
  await ask("What is my preference?");
  expect(JSON.stringify(requests.at(-1))).toContain(replacement.text);
  expect(JSON.stringify(requests.at(-1))).not.toContain(record.text);
  expect((await post("personal/forget", undefined, { ...auth, "X-Target": changed.ref })).status).toBe(204);
  expect(JSON.stringify((await read()).personal.records)).not.toContain("trains");
});

it("rejects duplicate corrections without retiring messages and keeps completed follow-ups closed", async () => {
  const script: object[] = [];
  const { enter } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  const save = async (text: string) => {
    script.push(tool("propose_memory", { kind: "follow-up", text }));
    await post("chat", { text }, auth);
    const { proposal } = (await read()).personal;
    expect((await post("personal/confirm", undefined, { ...auth, "X-Target": proposal.ref })).status).toBe(204);
    return (await read()).personal.records[0].ref;
  };
  const ref = await save("Call the studio");
  await save("Check the invoice");
  const target = { ...auth, "X-Target": ref };
  const before = (await read()).chat;
  expect((await post("personal/correct", { body: "Check the invoice" }, target)).status).toBe(409);
  expect((await read()).chat).toEqual(before);
  expect((await post("personal/complete", undefined, target)).status).toBe(204);
  const done = (await read()).personal.records.find((row: { completed?: number }) => row.completed);
  const rename = { ...auth, "X-Target": done.ref };
  expect((await post("personal/correct", { body: "Call studio" }, rename)).status).toBe(204);
  expect((await read()).personal.records[0]).toMatchObject({ completed: done.completed, text: "Call studio" });
});

it("refuses a replacement that became a duplicate in a different chat without retiring history", async () => {
  const script: object[] = [];
  const { enter } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  const confirm = (ref: string) => post("personal/confirm", undefined, { ...auth, "X-Target": ref });
  const save = async (text: string) => {
    script.push(tool("propose_memory", { kind: "fact", text }));
    expect((await post("chat", { text }, auth)).status).toBe(204);
    expect((await confirm((await read()).personal.proposal.ref)).status).toBe(204);
    return (await read()).personal.records[0].ref;
  };
  const ref = await save("Original");
  script.push(tool("read_memory", {}), tool("propose_memory", { kind: "fact", text: "Replacement", replace: ref }));
  expect((await post("chat", { text: "Update" }, auth)).status).toBe(204);
  const { chat: a, personal } = await read();
  expect(personal.proposal.replace).toBe(ref);
  expect((await post("chat/new", { id: a.id, revision: a.revision }, auth)).status).toBe(204);
  await read();
  await save("Replacement");
  const { chat: b } = await read();
  expect((await post("chat/select", { id: b.id, revision: b.revision, target: a.id }, auth)).status).toBe(204);
  const before = (await read()).chat;
  expect((await confirm(personal.proposal.ref)).status).toBe(409);
  expect((await read()).chat).toEqual(before);
});

it("reviews a connection separately from its saved source and can cancel it", async () => {
  const script: object[] = [];
  const { enter, requests } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  async function ask(text: string) {
    expect((await post("chat", { text }, auth)).status).toBe(204);
    return read();
  }
  async function decide(action: string, ref: string) {
    expect((await post("personal/" + action, undefined, { ...auth, "X-Target": ref })).status).toBe(204);
    return read();
  }
  expect((await ask("Arrange the graph")).proposal).toBeUndefined();
  expect(JSON.stringify(requests.at(-1))).toContain("Reset view");
  script.push(tool("propose_memory", { kind: "fact", text: "Jo lives in Hill" }));
  const saved = await decide("confirm", (await ask("Remember where Jo lives")).proposal.ref);
  const ref = saved.records[0].ref;
  async function propose() {
    script.push(tool("read_memory", { query: "Jo" }), tool("propose_memory_link", {
      action: "add", ref, subject: "Jo", object: "Hill", relation: "lives in",
    }));
    const result = await ask("Connect Jo to Hill");
    expect(result.proposal.connection.action).toBe("add");
    return result.proposal.ref;
  }
  const canceled = await decide("cancel", await propose());
  expect(canceled.records[0].links ?? []).toEqual([]);
  const confirmed = await decide("confirm", await propose());
  expect(confirmed.records).toMatchObject([{ ref, links: [{ subject: { name: "Jo" }, object: { name: "Hill" } }] }]);
  script.push({ role: "assistant", content: "Review the request to remove this connection." });
  const calls = requests.length;
  const removal = await ask("Remove only the graph connection between Jo and Hill. Keep the saved memory.");
  expect(requests).toHaveLength(calls);
  expect(removal.proposal?.connection).toMatchObject({ action: "remove", source: ref, link: { relation: "lives in" } });
  expect(removal.records).toEqual(confirmed.records);
  expect((await decide("cancel", removal.proposal.ref)).records).toEqual(confirmed.records);
});

it("reports failed lookups to Sam without creating a review or assuming a link is missing", async () => {
  const script = [tool("read_memory", { kind: "profile" }),
    { role: "assistant", content: "I couldn't verify the connection." }];
  const { enter, requests } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  expect((await post("chat", { text: "Check the connection to Hill" }, auth)).status).toBe(204);
  const result = await read();
  expect(result.personal.proposal).toBeUndefined();
  expect(result.chat.turns.at(-1).answer).toContain("couldn't verify");
  expect(JSON.stringify(requests.at(-1))).toContain("Invalid memory filter");
});

it("does not publish an invented graph review when the model skips the tool or the tool rejects it", async () => {
  const script: object[] = [];
  const { enter } = await setup(undefined, script);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  async function ask(answer: string, text = "Remove the graph connection between Eli and Hillford.") {
    script.push({ role: "assistant", content: answer });
    expect((await post("chat", { text }, auth)).status).toBe(204);
    const { chat, personal } = await read();
    expect(personal.proposal).toBeUndefined();
    return chat.turns.at(-1).answer;
  }
  expect(await ask("I've proposed removing the connection **Eli → Hillford**. Please confirm in Sam.")).toContain("No review card");
  script.push(tool("propose_memory_link", { ref: "missing", action: "remove", subject: "a", relation: "lives in", object: "b" }));
  expect(await ask("The connection removal is awaiting your confirmation.")).toContain("No review card");
  expect(await ask("Review the request to remove this connection. The saved memory stays unchanged.")).toContain("No review card");
  expect(await ask("All set.")).toContain("No review card");
  expect(await ask("I've submitted the connection removal for review.")).toContain("No review card");
  expect(await ask("I have proposed no changes to your memory. Which Eli do you mean?")).toContain("Which Eli");
  expect(await ask("I've proposed removing the link.", "Remove the link between Eli and Hillford.")).toContain("No review card");
  expect(await ask("Can you confirm the removal target? Which Eli do you mean?")).toContain("Which Eli");
  expect(await ask("I found two matching connections. Please specify which one.")).toContain("Please specify");
  expect(await ask("I couldn't find that connection. Which Eli do you mean?")).toContain("Which Eli");
});

it("does not use a reminder card as evidence for a graph edit", async () => {
  const { enter } = await setup(undefined, [
    tool("propose_reminder", { text: "Check graph", when: new Date(Date.now() + 600000).toISOString() }),
    { role: "assistant", content: "I've proposed removing the link." },
  ]);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  expect((await post("chat", { text: "Remove the graph connection and remind me to check it." }, auth)).status).toBe(204);
  const { chat, personal } = await read();
  expect(personal.proposal.kind).toBe("reminder");
  expect(chat.turns.at(-1).answer).not.toContain("proposed removing");
});

it.each(["fact", "reminder"])("keeps the first %s proposal when another tool proposes a change", async first => {
  const script = [
    tool("propose_memory", { kind: "fact", text: "The meeting is in June" }),
    tool("propose_reminder", { text: "Check agenda", when: new Date(Date.now() + 600000).toISOString() }),
  ];
  const { enter, requests } = await setup(undefined, first === "fact" ? script : script.reverse());
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  expect((await post("chat", { text: "Remember the meeting and remind me" }, headers((await read()).context))).status).toBe(204);
  expect((await read()).proposal.kind).toBe(first);
  expect(JSON.stringify(requests.at(-1))).toContain("already awaiting review");
});

it.each([
  ["Link Tom to Alice", "Done. See https://example.org", "No review card"],
  ["Please link the documentation to the installation guide", "See https://example.org", "https://example.org"],
  ["Link Tom to Alice", "All set.", "No review card"],
  ["Link Alice to Documentation in my memory graph", "All set.", "No review card"],
  ["Connect Gmail", "Open Settings.", "Open Settings."],
  ["Link the documentation to the installation guide", "See https://example.org", "https://example.org"],
  ["Link the documentation in your answer", "See https://example.org", "https://example.org"],
  ["Link to the original article", "See https://example.org", "https://example.org"],
  ["Add links to the sources in your previous answer", "See https://example.org", "https://example.org"],
  ["Connect Eli to Hillford", "All set.", "No review card"],
  ["Disconnect Eli from Hillford", "All set.", "No review card"],
  ["Unlink Eli from Hillford", "All set.", "No review card"],
  ["Link Eli to Hillford", "All set.", "No review card"],
  ["Add a graph of weekly mail volume", "Here is the chart.", "Here is the chart."],
])("distinguishes ordinary links from unsupported edits for %s", async (text, content, expected) => {
  const { enter } = await setup(undefined, [{ role: "assistant", content }]);
  const post = await enter();
  const read = async () => (await post("inbox")).json();
  const auth = headers((await read()).personal.context);
  expect((await post("chat", { text }, auth)).status).toBe(204);
  expect((await read()).chat.turns.at(-1).answer).toContain(expected);
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startSam } from "../src/assistant/personal/start.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { headers, settings, setup, sharedId, tool } from "./fixtures/assistant-personal.ts";

it("starts from just an endpoint, waits for the user's message and resumes after renewal", async () => {
  const { requests, enter, baseUrl } = await setup();
  const post = await enter();
  const data = await (await post("inbox")).json();
  expect(data.personal).toMatchObject({ destination: baseUrl, sources: [], model: "configured-model" });
  expect(data.chat.turns).toEqual([]);
  expect(data.sampleChat).toBeUndefined();
  expect(requests).toEqual([]);
  expect((await post("chat", { text: "Hello" }, { "X-Sam-Context": data.personal.context })).status).toBe(204);
  expect(requests).toEqual([{ path: "/chat/completions", body: expect.objectContaining({ model: "configured-model",
    messages: [{ role: "system", content: expect.stringContaining("Pacific/Auckland") }, { role: "user", content: "Hello" }] }) }]);
  const again = await enter();
  expect((await (await again("inbox")).json()).chat.turns).toMatchObject([{ text: "Hello", answer: "Hello from here." }]);
});

it("keeps personal history outside Mission Control's state and backups", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-personal-storage-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  await ensureHarnessRepository(root);
  const file = join(root, "sam.json");
  await writeFile(file, JSON.stringify({
    inference: { api: "openai-completions", model: "test", baseUrl: "https://model.invalid" }, dataDirectory: "private",
  }));
  const result = startSam(file, root);
  onTestFinished(async () => { await (await result.catch(() => null))?.stop(); });
  await expect(result).rejects.toThrow("outside");
});

function isGmailCall(path: string) {
  return path.split("/", 1)[0] === "gmail.googleapis.com";
}

it("counts only calls to the Gmail host in the monitoring fixture", () => {
  expect(isGmailCall("example.invalid/gmail.googleapis.com")).toBe(false);
  expect(isGmailCall("other.gmail.googleapis.com/messages")).toBe(false);
  expect(isGmailCall("gmail.googleapis.com/messages")).toBe(true);
});

it("requires a separate background grant and clears it on a fresh Google sign-in", async () => {
  const { connect, share, calls, state, api, origin, accountPath } = await settings();
  const id = await connect("gmail");
  await share(id);
  const initial = await state();
  expect(initial.accounts[0]?.monitoring).toBeUndefined();
  expect(calls.some(isGmailCall)).toBe(false);
  const access = accountPath(id);
  await api.patch(access).set(origin).send({ share: false, monitor: true }).expect(400);
  await api.patch(access).set(origin).send({ share: true, target: initial.sam!.id, monitor: true }).expect(204);
  await vi.waitFor(() => expect(calls.some(isGmailCall)).toBe(true));
  await vi.waitFor(async () => expect((await state()).accounts[0]?.monitoring?.state).toBe("delayed"));
  await api.patch(access).set(origin).send({ share: true, target: initial.sam!.id, monitor: false }).expect(204);
  const stopped = (await state()).accounts[0]!;
  expect(stopped.shared).toBe(true);
  expect(stopped.monitoring).toBeUndefined();
  await api.patch(access).set(origin).send({ share: true, target: initial.sam!.id, monitor: true }).expect(204);
  await connect("gmail");
  const renewed = (await state()).accounts[0]!;
  expect(renewed.monitoring).toBeUndefined();
  expect(renewed.shared).toBe(false);
});

it("allows only shared Gmail tools, preserves access across renewal and isolates other accounts", async () => {
  const { requests, enter, connect, calls, share, disconnect } = await settings([
    tool("search_gmail", { query: "workshop" }), tool("read_gmail", { id: "mail1" }),
    { role: "assistant", content: "Library." },
  ]);
  const first = await enter();
  const id = await connect("gmail");
  expect(calls).toHaveLength(2);
  expect(requests).toEqual([]);
  const original = (await (await first("inbox")).json()).personal;
  expect(original.sources).toEqual([]);
  expect(original.accounts).toEqual([{ id, group: id, providerId: "gmail", email: "one@example.test", shared: false }]);
  await share(id);
  const post = await enter();
  const snapshot = await (await post("inbox")).json();
  expect(snapshot.personal.accounts).toEqual([{ id, group: id, providerId: "gmail", email: "one@example.test", shared: true }]);
  expect(snapshot.personal.sources).toEqual([{ providerId: "gmail", email: "one@example.test", calendars: [] }]);
  expect(snapshot.personal.context).not.toBe(original.context);
  expect((await post("chat", { text: "Stale" }, headers(original.context))).status).toBe(409);
  expect((await post("chat", { text: "Which venue?" }, headers(snapshot.personal.context))).status).toBe(204);
  expect(requests).toHaveLength(3);
  const payloads = JSON.stringify(requests);
  expect(payloads).toContain("De workshop is verplaatst naar de bibliotheek.");
  expect(payloads).not.toMatch(/calendar_events|test-client-secret|test-access-token|test-refresh-token/);
  await disconnect(id);
  expect(calls.at(-1)).toBe("oauth2.googleapis.com/revoke");
  const other = await connect("gmail", "two");
  await share(other);
  expect((await (await post("inbox")).json()).chat.turns).toEqual([]);
  await disconnect(other);
  await share(await connect("gmail"));
  expect((await (await post("inbox")).json()).chat.turns).toMatchObject([{ text: "Which venue?", answer: "Library." }]);
});

it("reads only the shared calendar selected in Settings through the Inbox", async () => {
  const { requests, enter, connect, calendars, share, calls, state, accountPath, api, origin, reopen } =
    await settings([tool("calendar_events", {
      from: "2027-01-03T00:00:00+13:00", to: "2027-01-04T00:00:00+13:00",
    })]);
  const post = await enter();
  const id = await connect("google-calendar");
  expect((await (await post("inbox")).json()).personal.sources).toEqual([]);
  const shared = { id: sharedId, label: "Workshops", primary: false, writable: true, timeZone: "Pacific/Auckland" };
  expect((await calendars(id)).body).toEqual([
    { id: "one@example.test", label: "Private", primary: true, writable: true }, shared,
  ]);
  const { sam } = await state();
  await api.patch(accountPath(id)).set(origin).send({ share: true, target: sam!.id, calendarIds: ["unknown"] }).expect(400);
  await api.patch(accountPath(id)).set(origin).send({ share: true, target: "old-model", calendarIds: [sharedId] }).expect(400);
  await share(id, [sharedId]);
  const standalone = reopen();
  onTestFinished(() => standalone.close());
  expect((await standalone.settings()).accounts).toMatchObject([{ id, shared: false, calendars: [shared] }]);
  expect(await standalone.sources()).toEqual([]);
  const snapshot = await (await post("inbox")).json();
  expect(snapshot.personal.sources).toEqual([
    { providerId: "google-calendar", email: "one@example.test", calendars: [shared] },
  ]);
  expect(requests).toEqual([]);
  expect((await post("chat", { text: "My day?" }, headers(snapshot.personal.context))).status).toBe(204);
  expect(JSON.stringify(requests)).toContain("Workshop at 11");
  expect(JSON.stringify(requests)).not.toMatch(/gmail|Private/);
  expect(calls.filter(call => call.endsWith("/events"))).toEqual([
    "www.googleapis.com/calendar/v3/calendars/team%40group.calendar.google.com/events",
  ]);
});

it("never replays a previous provider account's turns after changing the key", async () => {
  const { enter, restart, requests } = await setup();
  await restart("key-one");
  const one = await enter();
  const original = await (await one("inbox")).json();
  expect((await one("chat", { text: "First account private message" }, headers(original.personal.context))).status).toBe(204);
  await restart("key-two");
  const two = await enter();
  const other = await (await two("inbox")).json();
  expect((await two("chat", { text: "Second account" }, headers(other.personal.context))).status).toBe(204);
  expect(JSON.stringify(requests.at(-1))).not.toContain("First account private message");
  expect(other.chat.turns).toEqual([]);
  await restart("key-one");
  expect((await (await (await enter())("inbox")).json()).chat.turns).toMatchObject([
    { text: "First account private message", answer: "Hello from here." },
  ]);
});

it("leaves denied and cancelled sign-ins disconnected", async () => {
  const { begin, enter, api, origin, calls } = await settings();
  const cancel = await begin("google-calendar");
  await api.delete(cancel.pending).set(origin).expect(204);
  await expect(fetch(cancel.callback)).rejects.toThrow();
  const denied = await begin("google-calendar");
  denied.callback.searchParams.set("error", "access_denied");
  expect((await fetch(denied.callback)).status).toBe(400);
  expect((await api.get(denied.pending).set(origin).expect(200)).body.status).toBe("failed");
  expect((await (await (await enter())("inbox")).json()).personal.sources).toEqual([]);
  expect(calls).toEqual([]);
});

it("keeps messages until Clear chat is confirmed, including across restarts", async () => {
  const { enter, restart } = await setup();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2027, 0, 1));
  onTestFinished(() => { clock.mockRestore(); });
  await restart("same-key");
  const post = await enter();
  const original = await (await post("inbox")).json();
  expect((await post("chat", { text: "Hello" }, headers(original.personal.context))).status).toBe(204);
  clock.mockReturnValue(Date.UTC(2028, 0, 1));
  await restart("same-key");
  const fresh = await enter();
  const now = await (await fresh("inbox")).json();
  expect(now.chat.turns).toMatchObject([{ text: "Hello", answer: "Hello from here." }]);
  const auth = headers(now.personal.context);
  const preview = await fresh("chat/clear/preview", undefined, { ...auth, "X-Revision": String(now.chat.revision) });
  const { review } = await preview.json();
  expect((await fresh("chat/clear/confirm", undefined, { ...auth, "X-Review": review })).status).toBe(204);
  await restart("same-key");
  const reopened = await enter();
  expect((await (await reopened("inbox")).json()).chat.turns).toEqual([]);
});

it("disconnects across sessions even when Google revocation fails", async () => {
  const { enter, connect, share, disconnect, requests } = await settings([], true);
  const id = await connect("gmail");
  await share(id);
  const first = await enter();
  const second = await enter();
  const previous = await (await second("inbox")).json();
  expect((await disconnect(id)).body.revocation).toBe("unconfirmed");
  expect((await (await first("inbox")).json()).personal.sources).toEqual([]);
  expect((await second("chat", { text: "Stale" }, headers(previous.personal.context))).status).toBe(409);
  expect((await (await second("inbox")).json()).personal.sources).toEqual([]);
  expect(requests).toEqual([]);
});

it("locks the session and keeps Gmail shared when the same account disconnects Calendar", async () => {
  const { enter, connect, share, calendars, disconnect, calls } = await settings();
  const session = await enter();
  await share(await connect("gmail"));
  const calendar = await connect("google-calendar");
  await calendars(calendar);
  await share(calendar, [sharedId]);
  const { personal } = await (await session("inbox")).json();
  expect(personal.sources).toHaveLength(2);
  expect(personal.accounts[0].group).toBe(personal.accounts[1].group);
  expect(personal.accounts[1].calendars).toEqual([{ label: "Workshops", primary: false }]);
  expect((await session("lock")).status).toBe(204);
  expect((await session("inbox")).status).toBe(401);
  expect((await disconnect(calendar)).body.revocation).toBe("local");
  expect(calls).not.toContain("oauth2.googleapis.com/revoke");
  const fresh = await enter();
  expect((await (await fresh("inbox")).json()).personal.sources).toEqual([
    { providerId: "gmail", email: "one@example.test", calendars: [] },
  ]);
});

it("preserves retained calendar checkpoints and gives reselected calendars a fresh generation", async () => {
  const { connect, calendars, state, api, accountPath, origin, google } = await settings();
  const id = await connect("google-calendar");
  await calendars(id);
  const target = (await state()).sam!.id;
  async function select(calendarIds: string[]) {
    await api.patch(accountPath(id)).set(origin).send({ share: true, monitor: true, calendarIds, target }).expect(204);
    return (await google.sources())[0]!;
  }
  const both = [sharedId, "one@example.test"];
  const first = await select(both);
  const retained = await select([sharedId]);
  expect(retained.monitor).toBe(first.monitor);
  expect(retained.calendarKeys).toEqual([first.calendarKeys![0]]);
  const next = await select(both);
  expect(next.calendarKeys![0]).toEqual(first.calendarKeys![0]);
  expect(next.calendarKeys![1]).not.toEqual(first.calendarKeys![1]);
});

it("reviews new mail before opening Sam, then grounds a discussion and dismisses locally", async () => {
  const title = "Workshop moved";
  const { connect, accountPath, arrivals, api, origin, state, requests, enter, calls } = await settings([
    tool("read_gmail", { id: "mail1" }),
    tool("propose_for_inbox", { source: "1", title, detail: "Go to the library." }),
  ]);
  const id = await connect("gmail");
  arrivals();
  await api.patch(accountPath(id)).set(origin).send({ share: true, monitor: true, target: (await state()).sam!.id }).expect(204);
  await vi.waitFor(() => expect(requests.length).toBe(3), { timeout: 2500 });
  expect(JSON.stringify(requests)).toContain("De workshop is verplaatst naar de bibliotheek.");
  const english = { role: "system", content: expect.stringContaining("in English") };
  expect(requests[0]).toMatchObject({ body: { messages: [english, { role: "user", content: expect.stringContaining("Nieuwe locatie") }] } });
  const post = await enter();
  const { personal, chat } = await (await post("inbox")).json();
  expect(chat.turns).toEqual([]);
  expect(personal.inbox).toMatchObject([{ title, source: { provider: "Gmail", summary: "Nieuwe locatie" } }]);
  const { ref } = personal.inbox[0];
  const context = headers(personal.context);
  const target = { ...context, "X-Target": ref };
  const count = calls.length;
  expect((await post("chat/discuss", { id: chat.id, revision: chat.revision, target: ref }, context)).status).toBe(204);
  const attached = (await (await post("inbox")).json()).chat;
  expect(attached.topic).toBe(ref);
  expect(attached.id).not.toBe(chat.id);
  expect((await post("chat", { text: "Perché?", topic: { id: ref, revision: 1 } }, context)).status).toBe(204);
  expect(requests.at(-1)).toMatchObject({ body: { messages: [english, { role: "user", content: "Perché?" }] } });
  expect(JSON.stringify(requests.at(-1))).toContain(title);
  const prompt = requests.at(-1) as { body: { messages: { content: string }[] } };
  expect(prompt.body.messages[0]!.content).toContain('"id":"mail1"');
  const linked = (await (await post("inbox")).json()).chat;
  expect(linked.conversations).toContainEqual(expect.objectContaining({ id: attached.id, topic: ref }));
  expect((await post("chat/new", { id: linked.id, revision: linked.revision }, context)).status).toBe(204);
  const separate = (await (await post("inbox")).json()).chat;
  expect(separate.turns).toEqual([]);
  expect((await post("chat/discuss", { id: separate.id, revision: separate.revision, target: ref }, context)).status).toBe(204);
  const reopened = (await (await post("inbox")).json()).chat;
  expect(reopened).toMatchObject({ id: linked.id, turns: linked.turns, topic: ref });
  expect((await post("personal/dismiss", undefined, target)).status).toBe(204);
  expect((await post("personal/dismiss", undefined, target)).status).toBe(409);
  expect((await (await post("inbox")).json()).personal.inbox).toEqual([]);
  expect(calls.length).toBe(count);
});

it("suspends denied sharing across restart and restores the grant only after the same account opts back in", async () => {
  const { google, connect, share, reopen, enter } = await settings([
    tool("propose_memory", { kind: "fact", text: "Blue notebook" })
  ]);
  const id = await connect("gmail");
  await share(id);
  const post = await enter();
  const auth = headers((await (await post("inbox")).json()).personal.context);
  expect((await post("chat", { text: "Remember my blue notebook" }, auth)).status).toBe(204);
  const { proposal } = (await (await post("inbox")).json()).personal;
  expect((await post("personal/confirm", undefined, { ...auth, "X-Target": proposal.ref })).status).toBe(204);
  const [before] = await google.sources();
  const fetcher = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) =>
    new URL(input).hostname === "oauth2.googleapis.com" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : fetcher(input, init));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4_000_000);
  try {
    await expect(before!.reads.readMail("x", AbortSignal.timeout(5000))).rejects.toThrow();
  } finally {
    clock.mockRestore();
    vi.stubGlobal("fetch", fetcher);
  }
  expect(await google.sources()).toEqual([]);
  const paused = await enter();
  expect((await (await paused("inbox")).json()).personal.records).toEqual([]);
  const restarted = reopen();
  expect((await restarted.settings()).accounts[0]?.reconnect).toBe(true);
  restarted.close();
  expect(await connect("gmail")).toBe(id);
  expect(await google.sources()).toEqual([]);
  await share(id);
  expect((await google.sources())[0]?.grant).toBe(before!.grant);
  const resumed = await enter();
  expect((await (await resumed("inbox")).json()).personal.records).toMatchObject([{ text: "Blue notebook" }]);
});

it("replaces an imported Desktop client only after all Google services disconnect", async () => {
  const { state, connect, disconnect, api, origin } = await settings();
  const replace = () => api.post("/api/connectors/google/client").set(origin).send({
    replace: true, installed: { client_id: "corrected-client", client_secret: "corrected-secret" },
  });
  const id = await connect("gmail");
  await replace().expect(400);
  await disconnect(id);
  await replace().expect(204);
  expect(await state()).toMatchObject({ configured: true, canReplaceClient: true });
  const result = await api.post("/api/connectors/google/gmail/connect").set(origin).send({}).expect(200);
  expect(new URL(result.body.url).searchParams.get("client_id")).toBe("corrected-client");
  await api.delete("/api/connectors/google/pending/" + result.body.id).set(origin).expect(204);
});

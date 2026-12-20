import { expect, it, vi } from "vitest";
import type { GoogleEffects } from "../src/assistant/personal/google-actions.ts";
import type { GoogleChangeDraft } from "../src/assistant/personal/contract.ts";
import { headers, settings, sharedId, tool } from "./fixtures/assistant-personal.ts";

const email = { to: "team@example.test", subject: "Workshop", body: "Can we meet at noon?" };
const propose = () => tool("propose_email", email);

function disposable() {
  const effects = new Map<string, GoogleChangeDraft>();
  let identity = "disposable-grant";
  const provider: GoogleEffects = {
    mode: "disposable",
    async grant(scope) { return { ...scope, id: identity, expiresAt: Date.now() + 60_000 }; },
    apply: vi.fn(async request => { effects.set(request.key, request.change); }),
    readBack: vi.fn(async request => effects.get(request.key)),
  };
  return { provider, rotate() { identity = "replacement"; } };
}

async function prepare(kind: "mail" | "event", script: object[], effects?: GoogleEffects) {
  const { connect, calendars, share, enter, changeEvent, restart } = await settings(script, false, effects);
  const id = await connect(kind === "mail" ? "gmail" : "google-calendar");
  if (kind === "event") await calendars(id);
  await share(id, kind === "event" ? [sharedId] : undefined);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  const act = async (op: string, ref: string, edit?: object) => (await post("personal/" + op,
    edit && { body: JSON.stringify(edit) }, { ...auth, "X-Target": ref })).status;
  const ask = () => post("chat", { text: kind === "mail" ? "Prepare an email." : "Move my event." }, auth);
  await ask();
  return { read, ask, act, changeEvent, restart, post, auth };
}

it("keeps the verified receipt when the user switches chats after confirming", async () => {
  const { provider } = disposable();
  const { post, read, act, auth } = await prepare("mail", [propose()], provider);
  const { chat, personal } = await (await post("inbox")).json();
  const original = provider.readBack;
  let switched: number | undefined;
  provider.readBack = async (request, signal) => {
    switched = (await post("chat/new", { id: chat.id, revision: chat.revision }, auth)).status;
    return original(request, signal);
  };
  expect(await act("confirm", personal.proposal.ref)).toBe(204);
  expect(switched).toBe(204);
  expect(provider.apply).toHaveBeenCalledTimes(1);
  expect((await read()).receipt).toMatchObject({ state: "verified" });
});

it("replaces an edited mail preview and requires a fresh confirmation for exactly one verified effect", async () => {
  const { provider } = disposable();
  const { read, act } = await prepare("mail", [propose()], provider);
  const draft = (await read()).proposal;
  expect(draft).toMatchObject({ kind: "google", allowed: true, change: { account: "one@example.test", ...email } });
  expect(provider.apply).not.toHaveBeenCalled();
  const edited = { ...email, to: "studio@example.test", body: "Would noon work?" };
  expect(await act("revise", draft.ref, edited)).toBe(204);
  const revised = (await read()).proposal;
  expect(revised.ref).not.toBe(draft.ref);
  expect(await act("confirm", draft.ref)).toBe(409);
  expect(provider.apply).not.toHaveBeenCalled();
  const results = await Promise.all([act("confirm", revised.ref), act("confirm", revised.ref)]);
  expect(results.sort()).toEqual([204, 409]);
  expect(provider.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(provider.apply).mock.calls[0]?.[0].change).toMatchObject(edited);
  expect(provider.readBack).toHaveBeenCalledTimes(1);
  expect((await read()).receipt).toMatchObject({ state: "verified", kind: "mail" });
});

it("can edit a read-only preview but never treats Google read access as a write grant", async () => {
  const { read, act } = await prepare("mail", [propose()]);
  const { proposal } = await read();
  expect(proposal.allowed).toBe(false);
  expect(await act("confirm", proposal.ref)).toBe(409);
  expect(await act("revise", proposal.ref, { ...email, to: "other@example.test" })).toBe(204);
  const updated = (await read()).proposal;
  expect(updated.allowed).toBe(false);
  expect(await act("cancel", updated.ref)).toBe(204);
  expect((await read()).receipt).toBeUndefined();
});

it("rechecks the selected calendar event version and the distinct write grant before dispatch", async () => {
  const { provider, rotate } = disposable();
  const move = () => tool("propose_event_move", { calendar: sharedId, event: "event1",
    start: "2027-01-03T13:00:00+13:00", end: "2027-01-03T14:00:00+13:00" });
  const reply = { role: "assistant", content: "Review the proposed move." };
  const { read, act, ask, changeEvent } = await prepare("event", [move(), reply, move(), reply, move(), reply], provider);
  const { proposal } = await read();
  expect(proposal.change).toMatchObject({ title: "Studio", from: "2027-01-03T11:00:00+13:00", calendar: "Workshops" });
  changeEvent();
  expect(await act("confirm", proposal.ref)).toBe(204);
  expect((await read()).receipt.state).toBe("stale");
  await ask();
  const held = (await read()).proposal;
  rotate();
  expect(await act("confirm", held.ref)).toBe(204);
  expect((await read()).receipt.state).toBe("stale");
  expect(provider.apply).not.toHaveBeenCalled();
  await ask();
  expect(await act("confirm", (await read()).proposal.ref)).toBe(204);
  expect(provider.apply).toHaveBeenCalledTimes(1);
  expect((await read()).receipt.state).toBe("verified");
});

it("records unknown outcomes durably and never replays an unverified effect", async () => {
  const { provider } = disposable();
  vi.mocked(provider.readBack).mockResolvedValueOnce(undefined);
  const { read, act, ask } = await prepare("mail", [propose(), { role: "assistant", content: "Review" }, propose()], provider);
  const first = (await read()).proposal;
  expect(await act("confirm", first.ref)).toBe(204);
  expect((await read()).receipt.state).toBe("unverified");
  expect(await act("confirm", first.ref)).toBe(409);
  await ask();
  expect(await act("confirm", (await read()).proposal.ref)).toBe(409);
  expect(provider.apply).toHaveBeenCalledTimes(1);
  expect((await read()).receipt.state).toBe("unverified");
});

it("retains unresolved effects after adding Calendar and reconnecting Gmail", async () => {
  const { provider } = disposable();
  vi.mocked(provider.readBack).mockResolvedValueOnce(undefined);
  const review = { role: "assistant", content: "Review" };
  const { connect, calendars, share, enter, disconnect } = await settings([propose(), review, propose(), review, propose()], false, provider);
  const first = await connect("gmail");
  await share(first);
  async function send() {
    const post = await enter();
    const read = async () => (await (await post("inbox")).json()).personal;
    const auth = headers((await read()).context);
    expect((await post("chat", { text: "Prepare an email." }, auth)).status).toBe(204);
    return (await post("personal/confirm", undefined, { ...auth, "X-Target": (await read()).proposal.ref })).status;
  }
  expect(await send()).toBe(204);
  const calendar = await connect("google-calendar");
  await calendars(calendar);
  await share(calendar, [sharedId]);
  expect(await send()).toBe(409);
  await disconnect(first);
  await share(await connect("gmail"));
  expect(await send()).toBe(409);
  expect(provider.apply).toHaveBeenCalledTimes(1);
});

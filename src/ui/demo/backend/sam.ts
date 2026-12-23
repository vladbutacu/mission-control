import type { PersonalAction, PersonalProfile, PersonalProposal } from "../../../assistant/personal/contract.ts";
import type { Exchange, Summary } from "../../../assistant/service/conversations.ts";
import type { ViewerSnapshot } from "../../../assistant/service/protocol.ts";
import type { Change, ClearChat } from "../../features/assistant/viewer/session.js";
import type { Send } from "../../features/assistant/viewer/conversation.js";
import { meetings } from "../fixtures/sam.js";

type Chat = Summary & { branches: Map<string, Exchange[]>; draft: string; position: number; turns: Exchange[]; proposal?: PersonalProposal };
type Listener = (snapshot: ViewerSnapshot) => void;

function conversation(title = "", turns: Exchange[] = []): Chat {
  return { id: crypto.randomUUID(), title, turns, branches: new Map(), draft: "", position: -1, revision: 1, draftRevision: 0 };
}

const calendar = "Design review from 10:00 to 11:00 and lunch with Maya from 13:00 to 14:00. You have two hours free between them.";
const chart = "Thursday has the fewest meetings, with one hour booked.";

function seed(dashboard: string) {
  const now = Date.now();
  const review = conversation("Design review", [{ text: "What’s on my calendar?", answer: calendar }]);
  const week = conversation("Meeting hours", [{ text: "Chart my meeting hours", answer: chart, visual: meetings }]);
  const profile: PersonalProfile = {
    dashboard, context: crypto.randomUUID(), timeZone: "UTC", name: "Sam",
    model: "Preset replies", destination: "Demo", sources: [], monitoring: "current",
    inbox: [{
      ref: "review", title: "Design review", detail: "Maya asked for the review notes before lunch.",
      source: { provider: "Calendar", account: "alex@example.com", calendar: "Work", when: "10:00 to 11:00 UTC" }, at: now
    }],
    records: [{ ref: "morning", kind: "preference", text: "Keep mornings free for design work.",
      at: now, origin: "chat", chatId: review.id }],
    reminders: [{ ref: "agenda", text: "Prepare the review agenda", due: now + 3600000, state: "scheduled" }]
  };
  return { profile, chats: [review, week], current: review };
}

function reply(chat: Chat, text: string): Exchange {
  const ref = crypto.randomUUID();
  delete chat.proposal;
  if (/remind/i.test(text)) {
    const due = new Date();
    due.setUTCDate(due.getUTCDate() + 1);
    due.setUTCHours(11, 15, 0, 0);
    chat.proposal = { kind: "reminder", ref, text: "Send the design review notes", due: due.getTime(), quiet: false };
    return { text, answer: "Here’s a sample reminder for tomorrow. The demo won’t send notifications." };
  }
  if (/remember/i.test(text)) {
    chat.proposal = { kind: "fact", ref, text: text.replace(/^remember (that )?/i, "") };
    return { text, answer: "Save this in demo memory until you reset or reload?" };
  }
  if (/chart|hours|graph|plot/i.test(text)) return { text, answer: chart, visual: meetings };
  if (/calendar|day|meeting|review|schedule/i.test(text) || chat.topic) return { text, answer: calendar };
  return { text, answer: "I use preset replies in this demo. Ask about your calendar, chart your meeting hours or ask me to remind you to send notes." };
}

// Both real viewer frames subscribe to one in-memory session owned by the demo tab.
export function createSam(dashboard: string) {
  let state = seed(dashboard);
  const listeners = new Set<Listener>();
  function snapshot(): ViewerSnapshot {
    const { current, profile, chats } = state;
    const conversations = chats.filter(row => row.turns.length || row.draft || row.topic).map(row => ({
      id: row.id, title: row.title || "Draft", revision: row.revision, draftRevision: row.draftRevision,
      hasDraft: !!row.draft, ...(row.topic && { topic: row.topic })
    }));
    const { branches: _branches, proposal, ...chat } = current;
    return structuredClone({
      health: { protocol: 1, epoch: "demo", mode: "ready", coverage: "interactive", lastSuccess: null },
      items: [], personal: { ...profile, ...(proposal && { proposal }) },
      chat: { ...chat, conversations }
    });
  }
  function publish() {
    const data = snapshot();
    for (const listener of listeners) listener(data);
  }
  function start() {
    state.current = conversation();
    state.chats.unshift(state.current);
  }
  const clearChat: ClearChat = async input => {
    if (input.op === "preview") return { review: state.profile.context };
    if (input.op === "confirm" && input.review === state.profile.context) {
      state.chats = [];
      start();
      publish();
    }
    return null;
  };
  const change: Change = async command => {
    const { current, chats } = state;
    const target = "target" in command ? chats.find(row => row.id === command.target) : undefined;
    switch (command.action) {
      case "new": start(); break;
      case "version": {
        const index = current.turns.findIndex(turn => turn.versions?.includes(command.target));
        const branch = current.branches.get(command.target);
        if (index < 0 || !branch) throw Error("Unknown version");
        current.branches.set(current.turns[index]!.id!, current.turns.slice(index));
        current.turns.splice(index, Infinity, ...branch);
        current.revision++;
        delete current.proposal;
        break;
      }
      case "discuss": {
        const existing = chats.find(row => row.topic === command.target);
        if (existing) { state.current = existing; break; }
        start();
        state.current.topic = command.target;
        state.current.title = state.profile.inbox?.find(item => item.ref === command.target)?.title ?? "Discussion";
        break;
      }
      case "select": if (target) state.current = target; break;
      case "rename": if (target) target.title = command.title; break;
      case "delete":
        state.chats = chats.filter(row => row !== target);
        if (target === current) start();
        break;
      case "draft": {
        const row = chats.find(item => item.id === command.id);
        if (!row) return;
        row.draft = command.draft;
        row.position = command.position;
        row.draftRevision++;
        break;
      }
    }
    publish();
  };
  const send: Send = async ({ text }, address) => {
    const { current, chats } = state;
    if (address && address.id !== current.id) throw Error("Chat changed");
    const index = address?.edit ? current.turns.findIndex(turn => turn.id === address.edit) : -1;
    if (address?.edit && index < 0) throw Error("Message changed");
    const exchange: Exchange = { ...reply(current, text), id: crypto.randomUUID(), sentAt: Date.now(), answeredAt: Date.now() };
    if (index >= 0) {
      const previous = current.turns[index]!;
      const versions = previous.versions ?? [previous.id!];
      versions.push(exchange.id!);
      previous.versions = exchange.versions = versions;
      current.branches.set(previous.id!, current.turns.splice(index));
    } else {
      if (current.draft === text && current.draftRevision === address?.draftRevision) current.draft = "";
      current.draftRevision++;
      current.position = -1;
    }
    current.turns.push(exchange);
    current.title ||= text.slice(0, 50);
    current.revision++;
    state.chats = [current, ...chats.filter(row => row !== current)];
    publish();
  };
  const act: PersonalAction = async (action, ref, body) => {
    const { current, profile } = state;
    const proposal = current.proposal;
    if (proposal?.ref === ref && (action === "confirm" || action === "cancel")) {
      if (action === "confirm") {
        if (proposal.kind === "reminder") {
          profile.reminders!.push({ ref, text: proposal.text, due: proposal.due, state: "scheduled" });
        } else if (proposal.kind === "fact") {
          profile.records!.push({ ref, kind: "fact", text: proposal.text, at: Date.now(), origin: "chat", chatId: current.id });
        }
      }
      delete current.proposal;
    } else if (action === "dismiss") profile.inbox = profile.inbox!.filter(item => item.ref !== ref);
    else if (action === "forget") profile.records = profile.records!.filter(item => item.ref !== ref);
    else if (action === "correct" && typeof body === "string") {
      const row = profile.records!.find(item => item.ref === ref);
      if (row) row.text = body;
    } else if (action === "remove-reminder") profile.reminders = profile.reminders!.filter(item => item.ref !== ref);
    else if (action === "edit-reminder" && typeof body === "object" && "due" in body) {
      const row = profile.reminders!.find(item => item.ref === ref);
      if (row) Object.assign(row, { text: body.text, due: body.due, timeZone: body.timeZone, revision: body.revision + 1 });
    } else throw Error("Unavailable in the demo");
    publish();
  };
  return {
    change, send, act, clearChat, snapshot,
    subscribe(listener: Listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    },
    reset() { state = seed(dashboard); publish(); }
  };
}

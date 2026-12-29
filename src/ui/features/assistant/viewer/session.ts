import type { SlackInput, SlackResponse } from "../../../../shared/assistant-slack.ts";
import type { DriveInput, DriveResponse } from "../../../../shared/assistant-drive.ts";
import type { BriefingControl, BriefingResponse } from "../../../../shared/assistant-briefing.ts";
import type { KnowledgeControl, KnowledgePreview, CorrectionPreview } from "../../../../shared/assistant-knowledge.ts";
import type { TicketControl, TicketResponse } from "../../../../shared/assistant-tickets.ts";
import type { Control as ConversationControl } from "../../../../assistant/service/conversations.ts";
import type { EngineeringControl, EngineeringPreview } from "../../../../shared/assistant-engineering.ts";
import type { PersonalAction } from "../../../../assistant/personal/contract.ts";
import { dashboardProof } from "./dashboard.js";
import type { RecordImpact } from "../../../../assistant/service/memory/records.ts";
import type { RecordRequest, RecordResponse } from "../../../../assistant/service/record-controls.ts";
import type { Delivery } from "../../../../assistant/service/memory/attention.ts";
import type { DecisionChoice } from "../../../../assistant/service/memory/correlations.ts";
import type { ReviewChange } from "../../../../assistant/service/review-options.ts";
import type { Action, Preview } from "../../../../assistant/service/source-controls.ts";
import type { Located, MemoryPreview, MemoryReceipt } from "../../../../assistant/service/memory-controls.ts";
import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import type { Message } from "../../../../assistant/service/discussion.ts";
type Input = { op: "preview"; ref: string; action: Action }
  | { op: "confirm" | "cancel"; review: string };
export type Control = (input: Input) => Promise<Preview | null>;
export type CheckPreview = MemoryPreview & { body?: string; impact?: RecordImpact };
export type CheckControl = (input: { op: "preview"; ref: string; action: ReviewChange["action"] | DecisionChoice["action"];
  body?: string } | { op: "confirm" | "cancel"; review: string }) => Promise<CheckPreview | null>;
type MemoryInput = { op: "preview"; ref: string } | { op: "confirm" | "cancel"; review: string }
  | { op: "clarify"; question: string; source: string };
export type MemoryControl = (input: MemoryInput) => Promise<MemoryPreview | MemoryReceipt | Located | null>;
export type ReportNotice = (ref: string, step: Delivery["step"]) => Promise<{ validFor: number }>;

export type ClearChat = (input: { op: "preview"; revision: number } | { op: "confirm" | "cancel"; review: string }) =>
  Promise<{ review: string } | null>;
type Session = { token: string; expiresAt: number };
type Replacement = { controller: AbortController; stream: Response; health: ViewerSnapshot["health"] };
const chatTimeout = 65000;
const accessTimeout = 6000;
export type ReaderSnapshot = ViewerSnapshot & { clearing?: true };
type Display = (state: ReaderSnapshot | "locked" | "connecting" | "reconnecting", message?: string) => void;

export type RecordControl = (input: RecordRequest) => Promise<RecordResponse | null>;
type Command = Exclude<ConversationControl, { action: "discuss" }> | Omit<Extract<ConversationControl, { action: "discuss" }>, "evidence">;
type Save = (command: Extract<Command, { action: "draft" }>) => Promise<void>;
export type Change = {
  (command: Command): Promise<void>;
  persist?: (flush: (save: Save) => Promise<void>) => Promise<void>;
};
export type Address = { edit?: string; id: string; revision: number; draftRevision: number };
type Content = SlackInput | DriveInput | Parameters<BriefingControl>[0] | Parameters<KnowledgeControl>[0] | Parameters<TicketControl>[0] | Parameters<EngineeringControl>[0] | Command | RecordRequest | Message | { body: string } | Exclude<Parameters<PersonalAction>[2], string | undefined>;
function post(path: string, credential: string, signal?: AbortSignal, headers: Record<string, string> = {}, message?: Content) {
  return fetch("/v1/" + path, {
    method: "POST", cache: "no-store", credentials: "omit", redirect: "error", mode: "same-origin",
    headers: { ...headers, Authorization: "Bearer " + credential }, keepalive: path === "lock" || path === "chat/draft",
    ...(message && { body: JSON.stringify(message) }),
    signal: signal ?? AbortSignal.timeout(6000),
  });
}

export function viewerSession(display: Display) {
  let reload: (() => Promise<void>) | undefined;
  let selected: string | undefined;
  let context: string | undefined;
  let session: Session | undefined;
  let pending: AbortController | undefined;
  let sampleChat = false;
  let savedRevision: number | undefined;
  let renewing: Promise<boolean> | undefined;
  let retryAt = 0;
  let retryDelay = 1000;
  let operations = 0;
  const drafts = new Set<Promise<void>>();
  let lastPulse = 0;
  let hiddenAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  let automatic = false;

  function lock(message = "") {
    selected = undefined;
    automatic = false;
    clear(message);
  }

  function clear(message = "") {
    pending?.abort();
    pending = undefined;
    clearInterval(timer);
    const previous = session;
    session = undefined;
    reload = undefined;
    sampleChat = false;
    context = undefined;
    savedRevision = undefined;
    renewing = undefined;
    retryAt = 0;
    retryDelay = 1000;
    display("locked", message);
    if (previous && Date.now() < previous.expiresAt) {
      const revoke = () => post("lock", previous.token).catch(() => {});
      if (drafts.size) void Promise.allSettled([...drafts]).then(revoke);
      else void revoke();
    }
  }

  function active(signal: AbortSignal) {
    if (signal.aborted || !session) return false;
    const now = Date.now();
    if (now >= session.expiresAt || now < lastPulse || now - lastPulse > 5000 || (hiddenAt && now - hiddenAt > 5000)) {
      clear("Session ended.");
      if (automatic) void open();
      return false;
    }
    return true;
  }

  async function connect(token: string, retry: boolean, replacement?: Replacement) {
    const controller = replacement?.controller ?? new AbortController();
    const { signal } = controller;
    pending = controller;
    if (!active(signal)) return;
    clearInterval(timer);
    timer = setInterval(() => {
      if (active(signal) && Date.now() >= retryAt) void renew();
    }, 500);
    let restoreId = replacement ? undefined : selected;
    let reading = false;
    let stale = false;
    let health = replacement?.health;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(expiry), { once: true });

    function present(snapshot: ViewerSnapshot, started: number) {
      health = snapshot.health;
      const chat = snapshot.chat ?? snapshot.sampleChat;
      selected = snapshot.chat?.id;
      sampleChat = !!chat;
      savedRevision = chat?.revision;
      context = snapshot.personal?.context;
      clearTimeout(expiry);
      if (snapshot.advisoriesValidFor !== undefined) {
        const independent = { ...snapshot };
        delete independent.advisories;
        delete independent.advisoriesValidFor;
        const remaining = started + snapshot.advisoriesValidFor - Date.now();
        if (!Number.isSafeInteger(remaining) || remaining <= 0) return display(independent);
        if (remaining <= 300000) {
          expiry = setTimeout(() => {
            if (!active(signal) || !health) return;
            display(independent);
            void refresh();
          }, remaining);
        }
      }
      display(snapshot);
    }

    async function refresh() {
      if (automatic && document.hidden) return clear();
      if (reading) {
        stale = true;
        return;
      }
      reading = true;
      try {
        do {
          stale = false;
          const started = Date.now();
          const inbox = await post("inbox", token, AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            restoreId ? { "X-Chat-Id": restoreId } : {});
          restoreId = undefined;
          if (!active(signal)) return;
          if (inbox.status === 409) { stale = true; continue; }
          if (!inbox.ok) return lock("Inbox unavailable.");
          const snapshot: ViewerSnapshot = await inbox.json();
          if (!active(signal)) return;
          if (!stale) present(snapshot, started);
          if (!automatic) retry = true;
        } while (stale);
      } catch {
        if (active(signal)) lock("Inbox unavailable.");
      } finally {
        reading = false;
      }
    }

    reload = refresh;
    try {
      const response = replacement?.stream ?? await post("updates", token, signal);
      if (!active(signal)) return;
      if (!response.ok || !response.body) return lock("Updates unavailable.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (!active(signal)) return;
        if (done) break;
        lastPulse = Date.now();
        const lines = (buffer + value).split("\n");
        buffer = lines.pop()!;
        const erase = lines.includes("erase");
        if (erase && health) {
          savedRevision = undefined;
          clearTimeout(expiry);
          display({ items: [], health, clearing: true });
        }
        if (erase || lines.includes("update")) void refresh();
      }
    } catch {
      if (signal.aborted) return;
    }
    if (!active(signal)) return;
    if (!retry) return lock("Connection lost.");
    if (automatic) {
      clear();
      if (document.hidden) return;
      display("reconnecting");
      const wait = new AbortController();
      pending = wait;
      await new Promise(resolve => setTimeout(resolve, 300));
      if (wait.signal.aborted) return;
      pending = undefined;
      if (!document.hidden) void start(undefined, false);
      return;
    }
    display("reconnecting");
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 300));
    if (pending === controller && session) void connect(token, false);
  }

  async function open() {
    automatic = true;
    if (!document.hidden) await start();
  }

  async function admission(signal: AbortSignal, code?: string) {
    const credential = code ?? await dashboardProof(signal);
    signal.throwIfAborted();
    const response = await post(code === undefined ? "session" : "unlock", credential, signal);
    if (!response.ok) throw Error("Unavailable");
    const grant: Session = await response.json();
    signal.throwIfAborted();
    if (automatic && (!grant.token || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()
      || Date.now() - lastPulse > 5000 || Date.now() < lastPulse)) throw Error("Expired");
    return grant;
  }

  // Keep the live composer mounted only across a fresh admission to the same conversation.
  async function replace(previous: Session, controller: AbortController, revision: number) {
    let next: Session | undefined;
    const subscription = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(accessTimeout)]);
    const cancel = () => subscription.abort();
    try {
      next = await admission(signal);
      // Overlap streams so an erase during the handover reaches at least one of them.
      signal.addEventListener("abort", cancel, { once: true });
      signal.throwIfAborted();
      const stream = await post("updates", next.token, subscription.signal);
      if (!stream.ok || !stream.body) return false;
      const inbox = await post("inbox", next.token, signal, selected ? { "X-Chat-Id": selected } : {});
      if (!inbox.ok) return false;
      const snapshot: ReaderSnapshot = await inbox.json();
      if (signal.aborted || !active(controller.signal) || document.hidden || !automatic || session !== previous ||
          snapshot.chat?.id !== selected ||
          drafts.size || next.expiresAt - Date.now() < chatTimeout || savedRevision !== revision ||
          (snapshot.chat ?? snapshot.sampleChat)?.revision !== revision || snapshot.personal?.context !== context ||
          document.querySelector("dialog[open]")) return false;
      signal.removeEventListener("abort", cancel);
      controller.abort();
      session = next;
      lastPulse = Date.now();
      retryAt = 0;
      retryDelay = 1000;
      void connect(next.token, true, { controller: subscription, stream, health: snapshot.health });
      void post("lock", previous.token).catch(() => {});
      return true;
    } catch { return false; }
    finally {
      signal.removeEventListener("abort", cancel);
      if (next && session !== next) {
        subscription.abort();
        void post("lock", next.token).catch(() => {});
      }
    }
  }

  function renew() {
    if (renewing) return renewing;
    if (!automatic || savedRevision === undefined || !pending || !session || operations || drafts.size || document.hidden ||
        session.expiresAt - Date.now() > chatTimeout + accessTimeout || document.querySelector("dialog[open]") ||
        !active(pending.signal)) return;
    const from = pending;
    const task = replace(session, from, savedRevision).then(ok => {
      if (!ok && !from.signal.aborted) {
        retryAt = Date.now() + retryDelay;
        retryDelay = Math.min(15000, retryDelay * 2);
      }
      return ok;
    }).finally(() => {
      if (renewing === task) renewing = undefined;
    });
    renewing = task;
    return task;
  }

  async function start(code?: string, retry = true) {
    if (pending || code === "") return;
    const controller = new AbortController();
    pending = controller;
    lastPulse = Date.now();
    display("connecting");
    try {
      const grant = await admission(AbortSignal.any([controller.signal, AbortSignal.timeout(accessTimeout)]), code);
      if (controller.signal.aborted) return;
      session = grant;
      void connect(grant.token, retry);
    } catch {
      if (!controller.signal.aborted) lock("Sam couldn’t connect to Mission Control.");
    }
  }

  function visibility() {
    if (automatic && document.hidden && !session && pending) clear();
    if (session && pending) active(pending.signal);
    hiddenAt = document.hidden ? Date.now() : 0;
    if (automatic && !document.hidden && !pending) void open();
  }
  function restore(event: PageTransitionEvent) { if (event.persisted) resume(); }
  function resume() { if (automatic && !pending) void open(); }
  function suspend() { clear(); }
  document.addEventListener("resume", resume);
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", suspend);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", restore);
  async function operate<T>(path: string, headers: Record<string, string>, message?: Content) {
    const target = context;
    const fresh = path === "chat" ? renew() : renewing;
    if (fresh && !await fresh) throw Error("Access unavailable");
    const signal = pending?.signal;
    if (!signal || !session || !active(signal) || (automatic && document.hidden) || target !== context) throw Error("Locked");
    if (path === "chat" && savedRevision !== undefined && session.expiresAt - Date.now() < chatTimeout) {
      throw Error("Access expiring");
    }
    operations++;
    try {
      const response = await post(path, session.token,
        AbortSignal.any([signal, AbortSignal.timeout((path === "chat" && sampleChat) || path === "slack" || path === "drive" ? chatTimeout : accessTimeout)]),
        target ? { ...headers, "X-Sam-Context": target } : headers, message);
      if (response.status === 409 && (path === "chat" || path === "drive" || path === "slack" || path.startsWith("chat/") || path.startsWith("personal/edit-")) && active(signal)) void reload?.();
      if (!response.ok) throw Error("Unavailable");
      const outcome = response.status === 204 ? null : await response.json() as T;
      if (!active(signal)) throw Error("Locked");
      return outcome;
    } finally { operations--; }
  }
  const control: Control = input => operate<Preview>("sources/" + input.op,
    input.op === "preview" ? { "X-Source": input.ref, "X-Action": input.action } : { "X-Review": input.review });
  const memory: MemoryControl = input => operate<MemoryPreview | MemoryReceipt | Located>("memory/" + input.op,
    input.op === "clarify" ? { "X-Question": input.question, "X-Source": input.source } :
      input.op === "preview" ? { "X-Memory": input.ref } : { "X-Review": input.review });
  const change: Change = async command => {
    if (command.action === "draft") return persist(save => save(command));
    await operate("chat/" + command.action, { "Content-Type": "application/json" }, command);
  };
  // Capture only the draft writer. Teardown can erase the viewer and abort every other operation immediately.
  async function persist(flush: (save: Save) => Promise<void>) {
    if (!pending || !session || !active(pending.signal)) throw Error("Locked");
    const grant = session;
    const target = context;
    const timeout = AbortSignal.timeout(accessTimeout);
    const task = flush(async command => {
      const response = await post("chat/draft", grant.token, timeout, {
        "Content-Type": "application/json", ...(target && { "X-Sam-Context": target }),
      }, command);
      if (response.status === 409 && session === grant) void reload?.();
      if (response.status !== 204) throw Error("Draft unavailable");
    });
    drafts.add(task);
    try { await task; }
    finally { drafts.delete(task); }
  }
  change.persist = persist;
  async function send(message: Message, address?: Address) {
    if (selected && address?.id !== selected) throw Error("Chat changed");
    await operate("chat", { "Content-Type": "application/json", ...(address && {
      Prefer: "respond-async", ...(address.edit && { "X-Edit-Id": address.edit }),
      "X-Chat-Id": address.id, "X-Revision": String(address.revision), "X-Draft-Revision": String(address.draftRevision),
    }) }, message);
  }
  const checks: CheckControl = input => {
    const body = input.op === "preview" && input.body !== undefined ? { body: input.body } : undefined;
    return operate<CheckPreview>("reviews/" + input.op,
      input.op === "preview" ? { "X-Target": input.ref, "X-Action": input.action, ...(body && { "Content-Type": "application/json" }) }
        : { "X-Review": input.review }, body);
  };
  const report: ReportNotice = async (ref, step) => {
    const lease = await operate<{ validFor: number }>("notices/" + step, {
      "X-Notice": ref,
      "X-Permission": typeof Notification === "undefined" ? "unavailable" : Notification.permission,
    });
    if (!lease || !(lease.validFor > 0)) throw Error("Reminder unavailable");
    return lease;
  };
  const records: RecordControl = input => operate<RecordResponse>("memory/records", { "Content-Type": "application/json" }, input);
  const clearChat: ClearChat = input => operate<{ review: string }>("chat/clear/" + input.op,
    input.op === "preview" ? { "X-Revision": String(input.revision) } : { "X-Review": input.review });
  const act: PersonalAction = async (action, ref, body) => {
    const content = typeof body === "string" ? { body } : body;
    await operate("personal/" + action, { "X-Target": ref, ...(content && { "Content-Type": "application/json" }) }, content);
  };
  async function drive(input: DriveInput) {
    const result = await operate<DriveResponse>("drive", { "Content-Type": "application/json" }, input);
    if (!result) throw Error("Unavailable");
    return result;
  }
  async function slack(input: SlackInput) {
    const result = await operate<SlackResponse>("slack", { "Content-Type": "application/json" }, input);
    if (!result) throw Error("Unavailable");
    return result;
  }
  const briefings: BriefingControl = input => operate<BriefingResponse>("engineering-briefing", { "Content-Type": "application/json" }, input);
  const knowledge: KnowledgeControl = input => operate<KnowledgePreview | CorrectionPreview | null>("project-knowledge", { "Content-Type": "application/json" }, input);
  const engineering: EngineeringControl = input => operate<EngineeringPreview>("project-access", { "Content-Type": "application/json" }, input);
  const tickets: TicketControl = input => operate<TicketResponse>("ticket-handoff", { "Content-Type": "application/json" }, input);
  return { act, engineering, slack, drive, knowledge, briefings, tickets, change, clearChat, records, open, unlock: (code: string) => start(code), lock, control, memory, checks, send, report };
}

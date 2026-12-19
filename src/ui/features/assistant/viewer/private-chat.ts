import { useLayoutEffect, useReducer, useRef } from "preact/hooks";
import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import type { Change } from "./session.js";
import type { Send } from "./conversation.js";

export type Chat = NonNullable<ViewerSnapshot["chat"]>;
type State = {
  draft: string; saved: string; position: number; savedPosition: number; draftRevision: number;
  writing?: Promise<void> | undefined; pendingDraft?: string; timer?: ReturnType<typeof setTimeout>;
  admitting?: Promise<void>;
  outgoing?: { text: string; revision: number; edit?: string; failed: boolean; typed?: boolean; retryOf?: number };
  error?: string; conflict?: boolean;
};
type Command = Parameters<Change>[0];
export type Action = Command extends infer C ? C extends { action: "draft" } ? never : Omit<C, "id" | "revision"> : never;

export function usePrivateChat(chat: Chat, change: Change | undefined, send: Send) {
  const states = useRef(new Map<string, State>()).current;
  const [, render] = useReducer(n => n + 1, 0);
  const id = chat.id ?? "";
  const revision = chat.revision ?? 0;
  const draft = chat.draft ?? "";
  const position = chat.position ?? -1;
  const draftRevision = chat.draftRevision ?? 0;
  const state: State = states.get(id) ?? { draft, saved: draft, position, savedPosition: position, draftRevision };
  states.set(id, state);
  const sent = state.outgoing;
  const progress = chat.progress?.status === "completed" ? undefined : chat.progress;
  const answered = sent && revision > sent.revision;
  if (answered) delete state.outgoing;
  if (progress && state.outgoing?.retryOf !== progress.sentAt) {
    const typed = !!sent?.typed || (progress.draftRevision !== undefined && draftRevision > progress.draftRevision);
    if (!progress.edit && !draft && progress.status !== "failed" && progress.text === state.saved &&
        state.draftRevision === draftRevision) {
      if (!typed && state.draft === state.saved) state.draft = "";
      state.saved = "";
    }
    state.outgoing = { text: progress.text, ...(progress.edit && { edit: progress.edit }), revision, typed, failed: progress.status === "failed" };
  }
  const attempt = state.outgoing;
  const pending = attempt?.failed ? undefined : attempt;
  const failed = attempt?.failed ? attempt : undefined;
  if (draftRevision > state.draftRevision && !state.writing) {
    const preserveNext = answered && !sent.edit && !draft && (sent.typed || state.draft !== sent.text);
    if (!preserveNext && (state.draft === state.saved || state.draft === draft)) state.draft = draft;
    else if (!preserveNext && draft !== state.saved) {
      state.conflict = true;
      state.error = "Another window saved a different draft.";
    }
    if (state.position === state.savedPosition) state.position = position;
    Object.assign(state, { saved: draft, savedPosition: position, draftRevision });
  }
  async function flush() {
    clearTimeout(state.timer);
    if (!change || !id) return;
    if (!state.writing && !state.error && state.draft === state.saved && state.position === state.savedPosition) return;
    return change.persist ? change.persist(write) : write(change);
  }
  async function write(saveDraft: (command: Extract<Command, { action: "draft" }>) => Promise<void>) {
    while (state.writing) await state.writing;
    if (state.error) throw Error("Draft changed");
    const { draft, position, draftRevision } = state;
    if (draft === state.saved && position === state.savedPosition) return;
    state.pendingDraft = draft;
    state.writing = saveDraft({ action: "draft", id, revision, draftRevision, draft, position }).then(() => {
      Object.assign(state, { saved: draft, savedPosition: position, draftRevision: draftRevision + 1 });
    }).catch(error => {
      state.error = "Couldn’t save this draft. Check your message and try again.";
      render(0);
      throw error;
    }).finally(() => { delete state.writing; delete state.pendingDraft; render(0); });
    await state.writing;
  }
  function save() { void flush().catch(() => {}); }
  function schedule() {
    clearTimeout(state.timer);
    state.timer = setTimeout(save, 300);
  }
  useLayoutEffect(() => {
    if (!state.error && (state.draft !== state.saved || state.position !== state.savedPosition)) schedule();
    const hide = () => { if (document.hidden) save(); };
    // Code after an await may never run when the dashboard removes its child frame.
    let leaving: string | undefined;
    function leave() {
      const { draft, pendingDraft, draftRevision, position } = state;
      if (leaving === draft || state.error || !change || !id) return;
      leaving = draft;
      if (pendingDraft === undefined) save();
      else if (pendingDraft !== draft) {
        void change({ action: "draft", id, revision, draftRevision, draft, position, pendingDraft }).catch(() => {});
      }
    }
    window.addEventListener("beforeunload", leave, true);
    window.addEventListener("pagehide", leave, true);
    document.addEventListener("freeze", leave, true);
    document.addEventListener("visibilitychange", hide, true);
    return () => {
      clearTimeout(state.timer);
      window.removeEventListener("beforeunload", leave, true);
      window.removeEventListener("pagehide", leave, true);
      document.removeEventListener("freeze", leave, true);
      document.removeEventListener("visibilitychange", hide, true);
    };
  }, [id, revision, draftRevision, progress?.sentAt]);
  async function run(action: Action) {
    if (!change || !id) return;
    await state.admitting;
    await flush();
    if (action.action === "delete" && action.target === id && action.targetDraftRevision === draftRevision) {
      action = { ...action, targetDraftRevision: state.draftRevision };
    }
    await change({ ...action, id, revision });
    if (action.action === "delete") states.delete(action.target);
  }
  async function transmit(text: string, edit?: string) {
    await flush();
    await send({ text, ...(chat.topic && { topic: { id: chat.topic, revision: 1 } }) },
      { id, revision, draftRevision: state.draftRevision, ...(edit && { edit }) });
  }
  async function submit(text: string, edit?: string) {
    if (!text.trim() || pending || state.admitting) return;
    const outgoing = { text, revision, ...(edit && { edit }), failed: false, ...(progress && { retryOf: progress.sentAt }) };
    state.outgoing = outgoing;
    state.position = -1;
    render(0);
    state.admitting = transmit(text, edit).catch(() => { outgoing.failed = true; });
    await state.admitting;
    delete state.admitting;
    render(0);
    return !outgoing.failed;
  }
  return {
    async revise(edit: string, text: string) {
      if (!await submit(text, edit)) throw Error("Edit unavailable");
    },
    run, submit, flush, error: state.error, position: state.position,
    pending: pending?.text, pendingEdit: pending?.edit,
    failed: failed?.edit ? undefined : failed?.text,
    failedEdit: failed?.edit ? { text: failed.text, retry: () => submit(failed.text, failed.edit) } : undefined,
    text: !pending?.edit && !pending?.typed && pending?.text === state.draft ? "" : state.draft,
    conflict: state.conflict ? state.saved : undefined,
    useSaved() {
      delete state.error;
      delete state.conflict;
      state.draft = state.saved;
      state.position = state.savedPosition;
      render(0);
    },
    retry() {
      delete state.error;
      delete state.conflict;
      render(0);
      save();
    },
    edit(text: string) {
      if (state.outgoing) state.outgoing.typed = true;
      if (state.outgoing?.failed && state.draft === state.outgoing.text) delete state.outgoing;
      if (!state.conflict) delete state.error;
      state.draft = text;
      schedule();
      render(0);
    },
    scroll(node: HTMLDivElement) {
      if (!node.clientHeight) return;
      const next = node.scrollHeight - node.clientHeight - node.scrollTop < 2 ? -1 : Math.max(0, Math.round(node.scrollTop));
      if (next === state.position) return;
      state.position = next;
      schedule();
    },
  };
}

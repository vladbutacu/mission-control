import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ActivitySurface } from "../../shared/assistant-visual.ts";
import type { ChatProgress, Conversation } from "../service/conversations.ts";
import { message, validAnswer, type Discussion, type SampleChat } from "../service/discussion.ts";
import type { SampleHistory } from "../service/sample-history.ts";

type Reply = { answer: string; memoryRefs?: string[]; chatTitle?: string; activity: boolean; sourceRead?: true; visual?: ActivitySurface };
type Request = {
  req: IncomingMessage; res: ServerResponse; session: Discussion; store: SampleHistory;
  active: () => boolean; valid: () => boolean; finish: (status: number, body?: unknown) => void;
  respond: (input: Omit<Parameters<SampleChat>[0], "snapshot">, signal: AbortSignal) => Promise<string | Reply>;
  saved: (revision: number) => void;
};
type Entry = { progress: ChatProgress; revision: number; controller?: AbortController };

export function createChatQueue(refresh: () => void) {
  const entries = new Map<string, Entry>();
  let tail = Promise.resolve();
  function cancel(id?: string) {
    for (const [key, entry] of entries) {
      if (id && key !== id) continue;
      entries.delete(key);
      entry.controller?.abort();
    }
  }
  function project<T extends Pick<Conversation, "id" | "revision" | "conversations" | "draft" | "draftRevision">>(chat: T) {
    const current = entries.get(chat.id);
    const progress = current?.revision === chat.revision ? current.progress : undefined;
    // Keep the submitted draft recoverable on disk until the reply commits. Any later revision belongs to the composer.
    const submitted = progress && progress.status !== "completed" && progress.status !== "failed" && !progress.edit &&
      progress.draftRevision === chat.draftRevision && progress.text === chat.draft;
    return { ...chat, ...(progress && { progress }), ...(submitted && { draft: "" }),
      conversations: chat.conversations.map(row => {
        const status = entries.get(row.id)?.progress.status;
        return status ? { ...row, status } : row;
      }) };
  }
  const busy = (id: string) => !!entries.get(id)?.controller;

  async function submit({ req, res, session, store, active, valid, respond, saved, finish }: Request) {
    const origin = session.sample;
    if (!origin?.id || origin.id !== session.selected || origin.revision === undefined) return finish(409);
    const { id, revision, draftRevision = 0 } = origin;
    const background = req.headers["prefer"] === "respond-async";
    const edit = req.headers["x-edit-id"];
    if (edit !== undefined && (typeof edit !== "string" || !edit)) return finish(409);
    const request = await message(req).catch(() => null);
    if (!request) return finish(422);
    const { text, topic } = request;
    if (req.headers["x-chat-id"] !== id || req.headers["x-revision"] !== String(revision) ||
        req.headers["x-draft-revision"] !== String(draftRevision) ||
        (topic && (topic.id !== origin.topic || session.topics?.get(topic.id) !== topic.revision))) return finish(409);
    if (origin.topic) request.topic = { id: origin.topic, revision: 1 };
    const end = edit ? origin.turns.findIndex(turn => turn.id === edit && turn.editable !== false) : origin.turns.length;
    const allowed = () => active() && valid() && id === session.selected && id === session.sample?.id &&
      session.sample.context === origin.context && session.sample.revision === revision &&
      session.sample.draftRevision === draftRevision && (!busy(id) || (!!edit && !sameEdit(id, edit)));
    if (end < 0 || !allowed()) return finish(409);
    const pending = await store.chats.begin({ id, revision, draftRevision, ...(edit && { edit }) }, text, allowed);
    if (!pending || !allowed()) return finish(409);

    cancel(id);
    const sentAt = Date.now();
    const controller = new AbortController();
    const progress = { text, sentAt, draftRevision, ...(edit && { edit }) };
    const entry: Entry = { progress: { ...progress, status: "queued" }, revision, controller };
    entries.set(id, entry);
    const disconnect = () => controller.abort();
    if (!background) res.once("close", disconnect);
    // Browser navigation can close the admitting request. Source revocation still cancels the job.
    const current = () => !controller.signal.aborted && valid() && (background || active());
    const run = async () => {
      if (!current()) return 409;
      entry.progress = { ...progress, status: "thinking" };
      refresh();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
      const aborted = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
      const turns = origin.turns.slice(0, end).map(({ text, answer }) => ({ text, answer }));
      const result = await Promise.race([respond({ message: request, turns, nameChat: pending.nameChat }, signal), aborted]);
      if (!current() || signal.aborted) return 409;
      const activity = typeof result === "object" ? result : null;
      const answer = activity?.answer ?? result;
      if (!validAnswer(answer)) return 422;
      const turn = { text, answer, id: randomUUID(), sentAt, answeredAt: Date.now() };
      const next = await store.chats.append(pending, {
        ...turn,
        ...(activity?.memoryRefs && { memoryRefs: activity.memoryRefs }),
        ...(activity?.chatTitle && { chatTitle: activity.chatTitle }),
        ...(activity?.activity && { activity: true }), ...(activity?.sourceRead && { sourceRead: true }),
        ...(activity?.visual && { visual: activity.visual }),
      }, () => current() && !signal.aborted);
      if (next === undefined) return 409;
      entry.revision = next;
      if (session.sample === origin) {
        origin.revision = next;
        delete origin.globalRevision;
        origin.turns.splice(end, origin.turns.length - end, turn);
      }
      saved(next);
      return 204;
    };
    const done = tail.then(run).catch(() => current() ? 503 : 409).then(status => {
      res.off("close", disconnect);
      if (entries.get(id) === entry) {
        delete entry.controller;
        if (!background) entries.delete(id);
        else entry.progress = status === 204 ? { status: "completed" } : { ...progress, status: "failed" };
        refresh();
      }
      return status;
    });
    tail = done.then(() => {});
    refresh();
    if (background) return finish(202, { sentAt });
    return finish(await done);
  }
  function sameEdit(id: string, edit: string) {
    const progress = entries.get(id)?.progress;
    return progress && progress.status !== "completed" && progress.edit === edit;
  }
  return { submit, cancel, busy, project };
}

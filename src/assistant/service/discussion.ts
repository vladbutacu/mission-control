import { viewerInput } from "./viewer-input.ts";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { exact, integer, label, requireValid } from "../../memory/engine.ts";
import type { Suggestion, Topic } from "./memory/advisory.ts";
import type { ViewerSnapshot } from "./protocol.ts";
import type { SampleHistory } from "./sample-history.ts";
import type { startAdvisoryService } from "./supervisor.ts";

type Service = Pick<Awaited<ReturnType<typeof startAdvisoryService>>, "discuss" | "read">;
export type Message = { text: string; topic?: Topic };
type Turns = NonNullable<ViewerSnapshot["sampleChat"]>["turns"];
export type SampleChat = (input: { message: Message; turns: Turns; snapshot: ViewerSnapshot; nameChat?: boolean }, signal: AbortSignal) => Promise<string>;
export type Supply = (message: Message, signal: AbortSignal) => Promise<Omit<Suggestion, "request"> | { answer: string } | null>;
export type Discussion = { selected?: string; evidence?: Map<string,string>; topics?: Map<string, number>; decisions?: Map<string, number>; answering?: AbortController;
  sample?: { context: string; globalRevision?: number; evidence?: string } & NonNullable<ViewerSnapshot["sampleChat"]>;
  clearChat?: { review: string; revision: number; expiresAt: number };
  discussion?: ViewerSnapshot["discussion"] };

export function projectDiscussion(session: Discussion, snapshot: ViewerSnapshot) {
  session.topics = new Map((snapshot.advisories ?? []).flatMap(item =>
    item.status === "ready" && item.id && item.revision !== undefined ? [[item.id, item.revision] as const] : []));
  session.decisions = new Map(snapshot.items.filter(item => item.decision).map(item => [item.id, item.revision]));
  const topic = session.discussion?.topic;
  if (topic && session.decisions.get(topic.id) !== topic.revision) delete session.discussion;
  return session.discussion;
}

export async function message(req: IncomingMessage): Promise<Message> {
  const value = await viewerInput(req);
  exact(value, "text", ...(value.topic === undefined ? [] : ["topic"]));
  requireValid(label(value.text));
  if (value.topic !== undefined) {
    exact(value.topic, "id", "revision");
    requireValid(label(value.topic.id) && integer(value.topic.revision));
  }
  return value;
}

export function validAnswer(answer: unknown): answer is string {
  return typeof answer === "string" && !!answer.trim() && !/[^\P{Cc}\t\n\r]/u.test(answer);
}

type Responder = (Service & { reply: Supply }) | {
  read: Service["read"];
  sampleChat: SampleChat;
  history?: SampleHistory;
};

export async function clearChat(req: IncomingMessage, session: Discussion, history: SampleHistory,
  active: () => boolean, finish: (status: number, data?: unknown) => void, refresh: () => void) {
  const sample = session.sample;
  if (!sample || (!sample.conversations?.length && !sample.turns.length && !sample.earlier?.length) || sample.revision === undefined || !active()) return finish(409);
  if (req.url === "/v1/chat/clear/preview") {
    if (req.headers["x-revision"] !== String(sample.revision)) return finish(409);
    const review = randomBytes(24).toString("base64url");
    session.clearChat = { review, revision: sample.globalRevision ?? sample.revision, expiresAt: Date.now() + 30000 };
    return finish(200, { review });
  }
  const held = session.clearChat;
  if (!held || held.review !== req.headers["x-review"]) return finish(409);
  delete session.clearChat;
  if (req.url === "/v1/chat/clear/cancel") return finish(204);
  const valid = () => active() && session.sample === sample && held.revision === (sample.globalRevision ?? sample.revision) && Date.now() < held.expiresAt;
  if (!valid() || !await history.clear(held.revision, valid)) return finish(409);
  refresh();
  return finish(204);
}

export async function chat(req: IncomingMessage, res: ServerResponse, session: Discussion, service: Responder,
  active: () => boolean, finish: (status: number) => void, refresh: () => void) {
  if (session.answering) return finish(409);
  const controller = new AbortController();
  session.answering = controller;
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout("sampleChat" in service ? 60000 : 5000)]);
  const valid = () => !signal.aborted && active();
  try {
    const origin = session.sample;
    if (req.headers["x-edit-id"] !== undefined) return finish(409);
    const request = await message(req).catch(() => null);
    if (!request) return finish(422);
    const { text, topic } = request;
    const decision = topic && session.decisions?.get(topic.id) === topic.revision;
    if (!valid() || (topic && !decision && session.topics?.get(topic.id) !== topic.revision)) return finish(409);
    const aborted = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
    if ("sampleChat" in service) {
      const sample = origin;
      if (!sample || sample !== session.sample) return finish(409);
      const snapshot = await service.read();
      const current = () => valid() && sample === session.sample;
      if (!current()) return finish(409);
      const history = service.history;
      if (history && (await history.read()).revision !== sample.revision) {
        refresh();
        return finish(409);
      }
      if (!current()) return finish(409);
      const input = structuredClone({ message: request, turns: sample.turns.map(({text, answer}) => ({text, answer})), snapshot });
      const answer = await Promise.race([service.sampleChat(input, signal), aborted]);
      if (!valid()) return finish(409);
      if (!validAnswer(answer)) return finish(422);
      await service.read();
      if (!current()) return finish(409);
      const turn = { text, answer };
      if (history) {
        if (sample.revision === undefined || !await history.append(sample.revision, turn, current)) {
          refresh();
          return finish(409);
        }
        sample.revision++;
      }
      sample.turns.push(turn);
      refresh();
      return finish(204);
    }
    async function current() {
      return (await service.read()).items.some(row => row.decision && row.id === topic?.id && row.revision === topic.revision);
    }
    if (decision && (!await current() || !valid())) return finish(409);
    const answer = await Promise.race([
      service.reply(structuredClone(request), signal), aborted,
    ]);
    if (!valid()) return finish(409);
    if (!answer) return finish(503);
    if ("answer" in answer) {
      exact(answer, "answer");
      if (!decision || !topic || !label(answer.answer)) return finish(422);
      if (!await current() || !valid()) return finish(409);
      session.discussion = { topic, text, answer: answer.answer };
      refresh();
      return finish(204);
    }
    if (decision) {
      const rule = answer.change?.followUp;
      if (!topic || rule?.kind !== "reminder" || rule.anchor?.id !== topic.id ||
          rule.anchor.revision !== topic.revision || !await current() || !valid()) return finish(409);
    }
    const result = await service.discuss({ ...answer, request: text }, decision ? null : topic ?? null, valid);
    if (result.status === "conflict") return finish(409);
    if (result.status === "ready" || result.status === "clarify") delete session.discussion;
    return finish(result.status === "ready" || result.status === "clarify" ? 204 : 503);
  } finally {
    res.off("close", disconnect);
    controller.abort();
    delete session.answering;
  }
}

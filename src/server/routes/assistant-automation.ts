import type { automationConsent } from "./assistant-consent.ts";
import type { RuleDraft } from "../../shared/assistant-automation.ts";
import type { Express } from "express";
import { automationReply, type AutomationPlanner } from "../../assistant/automation.ts";
import { previewPolicy } from "../../assistant/inbox-policy.ts";
import { simulatedZone, uuid, validEngineeringChoice, type EngineeringChoice } from "../../shared/assistant-simulation.ts";
import type { reviewNavigation } from "./assistant-review.ts";
import { asyncRoute } from "./helpers.ts";

export const automationPath = "/api/assistant/automation";

type Input = { version: 1; sessionId: string; choice: EngineeringChoice; message: string; continuation?: string };
type Reviews = ReturnType<typeof reviewNavigation>;
export type FeedbackLock = <T>(run: (saved: { sessionId: string }, state: unknown, now: number, clock: () => number) => Promise<T>, mode: "existing") => Promise<T>;

function valid(input: unknown): input is Input {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const item = input as Input;
  return item.version === 1 && uuid(item.sessionId) && validEngineeringChoice(item.choice) &&
    typeof item.message === "string" && item.message.length <= 2048 && !!item.message.trim() &&
    (Object.hasOwn(item, "continuation") ? uuid(item.continuation) && Object.keys(item).length === 5 : Object.keys(item).length === 4);
}

export function registerAutomation(app: Express, reviews: Reviews, planner: AutomationPlanner, locked: FeedbackLock,
  consent?: ReturnType<typeof automationConsent>) {
  let context: { mapping: string; token: string; previous: unknown; questions: number; expires: number } | undefined;
  let revision = 0;

  async function check(input: Input, sessionId: string, cancellation: AbortSignal): Promise<
    { scope: RuleDraft["scope"] } | { status: 401 | 409; error: string }
  > {
    if (sessionId !== input.sessionId) return { status: 401, error: "session_mismatch" } as const;
    const token = reviews.match(sessionId, input.choice);
    const signal = token && await reviews.verify(sessionId, input.choice, false, cancellation);
    cancellation.throwIfAborted();
    if (!signal || signal.project !== token.project || signal.target !== input.choice.target ||
        signal.revision !== input.choice.revision || signal.generation !== token.generation ||
        (input.continuation && (input.continuation !== context?.token || input.choice.mapping !== context.mapping ||
          context.expires <= Date.now()))) return { status: 409, error: "stale_review" } as const;
    const { project, target, revision, generation, workflowDigest } = signal;
    return { scope: { project, target, revision, generation, workflowDigest } };
  }

  app.post(automationPath, asyncRoute(async (req, res) => {
    const input: unknown = req.body;
    if (!valid(input)) {
      res.status(422).json({ error: "invalid_action" });
      return;
    }
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    try {
      const start = await locked(async ({ sessionId }) => {
        const grant = await check(input, sessionId, signal);
        if ("error" in grant) return grant;
        consent?.clear();
        return { turn: ++revision, previous: input.continuation ? context?.previous : undefined };
      }, "existing");
      if ("error" in start) {
        res.status(start.status).json({ error: start.error });
        return;
      }
      signal.throwIfAborted();
      const value = await planner({ message: input.message, previous: start.previous, signal });
      signal.throwIfAborted();
      const result = await locked(async ({ sessionId }, _state, _now, clock) => {
        const grant = await check(input, sessionId, signal);
        if ("error" in grant) return { status: grant.status, data: { error: grant.error } };
        if (start.turn !== revision) return { status: 409, data: { error: "stale_review" } };
        signal.throwIfAborted();
        const now = clock();
        const data = automationReply(value, grant.scope, now, simulatedZone);
        if (data.kind === "preview") consent?.prepare(sessionId, input.choice, data, now);
        const questions = data.kind === "clarify" ? 1 + (input.continuation ? context?.questions ?? 0 : 0) : 0;
        if (questions > 2) {
          context = undefined;
          return { status: 200, data: { kind: "unsupported", reason: "Please start again with whose reviews to check and the local time." } };
        }
        context = data.kind === "unsupported" ? undefined : {
          mapping: input.choice.mapping, token: data.continuation, expires: Date.now() + previewPolicy.lifetimeMs,
          questions,
          previous: data.kind === "preview" ? value : {
            kind: "clarify", question: data.question, request: input.message, previous: start.previous,
          },
        };
        return { status: 200, data };
      }, "existing");
      res.status(result.status).json(result.data);
    } catch {
      res.status(503).json({ error: "preview_unavailable" });
    }
  }));
}

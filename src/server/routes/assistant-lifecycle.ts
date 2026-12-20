import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Express } from "express";
import type { AutomationPlanner } from "../../assistant/automation.ts";
import { applyChange, inspectLifecycle, prepareChange, type LifecycleContext } from "../../assistant/automation-lifecycle.ts";
import type { RunStore } from "../../assistant/automation-watch.ts";
import type { LifecycleRequest, LifecycleResult, ManagedRule, RuleChange, RuleQuote, RuleReference } from "../../shared/assistant-lifecycle.ts";
import { uuid } from "../../shared/assistant-simulation.ts";
import { asyncRoute } from "./helpers.ts";
import { automationPath, type FeedbackLock } from "./assistant-automation.ts";
import { reviewProjection } from "./assistant-review.ts";

export const lifecyclePath = automationPath + "/lifecycle";
const stale = { status: 409, data: { error: "refresh_rule" } };
const invalid = { status: 422, data: { error: "invalid_request" } };
const wrongSession = { status: 401, data: { error: "session_mismatch" } };
const unavailable = { status: 503, data: { error: "rule_unavailable" } };

function success(data: LifecycleResult) {
  return { status: 200, data };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function change(value: unknown): value is RuleChange {
  if (!object(value)) return false;
  const { operation, time } = value;
  if (operation === "next" || operation === "reschedule") {
    return Object.keys(value).length === 2 && typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  }
  return Object.keys(value).length === 1 && typeof operation === "string" &&
    ["pause", "resume", "retire", "restore", "recover", "undo"].includes(operation);
}

function validReference(value: unknown): value is RuleReference {
  return object(value) && Object.keys(value).length === 3 && typeof value["id"] === "string" &&
    Number.isSafeInteger(value["revision"]) && typeof value["snapshot"] === "string";
}

function valid(input: unknown): input is LifecycleRequest {
  if (!object(input) || input["version"] !== 1 || !uuid(input["sessionId"])) return false;
  const size = Object.keys(input).length;
  switch (input["operation"]) {
    case "ask": return typeof input["message"] === "string" && !!input["message"].trim() && input["message"].length <= 2048 &&
      (Object.hasOwn(input, "reference") ? size === 5 && validReference(input["reference"]) : size === 4);
    case "preview": return size === 5 && validReference(input["reference"]) && change(input["change"]);
    case "cancel":
    case "confirm": return size === 5 && uuid(input["confirmationId"]) && object(input["quote"]);
    default: return false;
  }
}

function reference(item: ManagedRule | null) {
  return item ? { id: item.id, revision: item.revision, snapshot: item.snapshot } : null;
}

function requestFromPlan(value: unknown, item: ManagedRule | null, selected: boolean) {
  if (!object(value)) return;
  const count = Object.keys(value).length;
  if (value["kind"] === "inventory" && count === 1) return success({ kind: "inventory", item });
  if (value["kind"] === "clarify" && count === 2 && value["field"] === "time") {
    return success({ kind: "clarify", question: "What time would you prefer?" });
  }
  const choose = success({ kind: "clarify", question: "Which reminder do you mean? Choose it in Schedule." });
  if (value["kind"] === "clarify" && value["field"] === "rule" && count === 2) return choose;
  if (value["kind"] !== "explain" && value["kind"] !== "manage") return;
  const target = Object.hasOwn(value, "target");
  if (count !== (value["kind"] === "explain" ? 1 : 2) + Number(target)) return;
  if (!item || (target ? value["target"] !== item.id : !selected)) return choose;
  if (value["kind"] === "explain") return success({ kind: "explain", item });
  if (change(value["change"])) return { requested: value["change"] };
}

export function lifecycleService(root: string, store: RunStore, planner: AutomationPlanner, locked: FeedbackLock) {
  const projection = reviewProjection(root);
  let pending: { owner: string; confirmationId: string; quote: RuleQuote } | undefined;
  let turn = 0;
  function context(owner: string, clock: () => number): LifecycleContext {
    return { root, owner, clock, store, source: projection.current() };
  }

  function enabled() {
    if (process.env["HARNESS_SAM_ACTIVATION"] === "1") return true;
    pending = undefined;
    turn++;
    return false;
  }

  async function propose(current: LifecycleContext, ref: RuleReference, request: RuleChange) {
    const quote = await prepareChange(current, ref, request);
    if (!quote || !enabled()) return stale;
    const confirmationId = randomUUID();
    pending = { owner: current.owner, confirmationId, quote };
    return success({ kind: "proposal", quote, confirmationId });
  }

  async function handle(input: LifecycleRequest, signal: AbortSignal) {
    const start = await locked(async ({ sessionId }, _state, _now, clock) => {
      if (input.sessionId !== sessionId) return wrongSession;
      if (!enabled()) return stale;
      signal.throwIfAborted();
      const current = context(sessionId, clock);
      if ("confirmationId" in input) {
        if (pending?.owner !== sessionId || pending.confirmationId !== input.confirmationId ||
            !isDeepStrictEqual(pending.quote, input.quote)) return stale;
        const { quote, confirmationId } = pending;
        pending = undefined;
        turn++;
        if (input.operation === "cancel") return success({ kind: "cancelled", confirmationId });
        const item = await applyChange(current, quote, confirmationId);
        return item ? success({ kind: "changed", confirmationId, item }) : stale;
      }
      pending = undefined;
      turn++;
      if (input.operation === "preview") return propose(current, input.reference, input.change);
      const item = await inspectLifecycle(current);
      if (input.reference && !isDeepStrictEqual(input.reference, reference(item))) return stale;
      return { item, turn };
    }, "existing");
    if ("status" in start) return start;
    if (input.operation !== "ask") return invalid;
    const item = start.item;
    const activity = item && { id: item.id, title: item.title, trigger: { ...item.trigger }, state: item.state, allowed: [...item.allowed] };
    signal.throwIfAborted();
    const planned = await planner({ message: input.message, previous: undefined, activity, signal });
    signal.throwIfAborted();
    return locked(async ({ sessionId }, _state, _now, clock) => {
      if (sessionId !== input.sessionId) return wrongSession;
      if (!enabled() || start.turn !== turn) return stale;
      const current = context(sessionId, clock);
      const fresh = await inspectLifecycle(current);
      signal.throwIfAborted();
      if (!isDeepStrictEqual(reference(fresh), reference(item))) return stale;
      const action = requestFromPlan(planned, fresh, !!input.reference);
      if (!action) return invalid;
      if ("status" in action) return action;
      const ref = reference(fresh);
      return ref ? propose(current, ref, action.requested) : stale;
    }, "existing");
  }

  function register(app: Express) {
    app.post(lifecyclePath, asyncRoute(async (req, res) => {
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
      try {
        const input: unknown = req.body;
        const result = valid(input) ? await handle(input, signal) : invalid;
        res.status(result.status).json(result.data);
      } catch (error) {
        const failure = (error as NodeJS.ErrnoException).code === "ENOENT" ? wrongSession : unavailable;
        res.status(failure.status).json(failure.data);
      }
    }));
  }

  return {
    register,
    read: (owner: string, clock: () => number) => enabled() ? inspectLifecycle(context(owner, clock)) : undefined,
  };
}

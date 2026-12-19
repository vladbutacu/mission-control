import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import type { LifecycleInput, LifecycleRequest, LifecycleResult, ManagedRule, RuleReference } from "../../../shared/assistant-lifecycle.ts";
import type { AssistantSimulation } from "../../../shared/assistant-simulation.ts";

export const messageLimit = 2048;

function reference({ id, revision, snapshot }: RuleReference) {
  return { id, revision, snapshot };
}

function matches(a: RuleReference | null | undefined, b: RuleReference | null | undefined) {
  return a?.id === b?.id && a?.revision === b?.revision && a?.snapshot === b?.snapshot;
}

function received(input: LifecycleInput, result: LifecycleResult, item: ManagedRule | null) {
  if (input.operation === "cancel") return result.kind === "cancelled" && result.confirmationId === input.confirmationId;
  if (input.operation === "confirm") {
    if (result.kind !== "changed" || result.confirmationId !== input.confirmationId) return false;
    const { reference: before, change } = input.quote;
    const after = result.item;
    if (after.id !== before.id || !Number.isSafeInteger(after.revision) || after.revision < before.revision ||
      (after.revision === before.revision && (change.operation !== "recover" || after.snapshot === before.snapshot))) return false;
    switch (change.operation) {
      case "pause": return after.state === "paused";
      case "retire": return after.state === "retired";
      case "recover":
      case "restore":
      case "resume": return after.state === "active";
      case "reschedule": return after.trigger.time === change.time && after.state === item?.state;
      case "next": return after.nextRun === input.quote.nextRun && after.trigger.time === item?.trigger.time;
      case "undo": return after.state !== "revoked";
    }
  }
  if (result.kind === "proposal") {
    const { change, reference: target, summary } = result.quote;
    return !!result.confirmationId && !!summary.trim() && !!item && matches(item, target)
      && item.allowed.includes(change.operation)
      && (input.operation === "ask" || (input.operation === "preview" && input.change.operation === change.operation));
  }
  return input.operation === "ask" && (result.kind === "clarify" ? !!result.question.trim()
    : (result.kind === "inventory" || result.kind === "explain") && matches(item, result.item));
}

export function useLifecycle(data: AssistantSimulation, check: () => Promise<AssistantSimulation | null>) {
  const sessionId = data.feedback?.sessionId;
  const item = data.lifecycle ?? null;
  const enabled = !!sessionId && data.lifecycle !== undefined;
  const [reply, answer] = useState<LifecycleResult | null>(null);
  const [failed, fail] = useState(false);
  const [pending, wait] = useState(false);
  const [selected, select] = useState<RuleReference | null>(null);
  const [question, remember] = useState("");
  const loading = useRef(false);
  const current = useRef(item);
  current.current = item;
  const stale = reply?.kind === "proposal" && (!matches(item, reply.quote.reference)
    || !item?.allowed.includes(reply.quote.change.operation));
  useLayoutEffect(() => {
    if (!matches(item, selected)) select(null);
    if (reply && "item" in reply && !matches(item, reply.item)) answer(null);
  }, [item, selected, reply]);

  async function send(input: LifecycleInput) {
    if (!enabled || !sessionId || loading.current) return false;
    loading.current = true;
    wait(true);
    fail(false);
    answer(null);
    remember(input.operation === "ask" ? input.message : "");
    try {
      const body: LifecycleRequest = { version: 1, sessionId, ...input };
      const result = await api<LifecycleResult>("/api/assistant/automation/lifecycle", {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
      });
      if (!result || !matches(item, current.current) || !received(input, result, item)) throw new Error("unverified");
      if (result.kind === "changed") {
        const latest = await check();
        if (!matches(latest?.lifecycle, result.item)) throw new Error("outdated");
      }
      answer(result);
      return true;
    } catch {
      fail(true);
      await check();
      return false;
    } finally {
      loading.current = false;
      wait(false);
    }
  }
  function ask(message: string, target = selected) {
    if (message.length > messageLimit) return Promise.resolve(false);
    return send({ operation: "ask", message, ...(target && { reference: reference(target) }) });
  }
  return { item, enabled, reply: stale ? null : reply, failed: stale || failed, pending, selected, select, question, ask, send };
}

export type Lifecycle = ReturnType<typeof useLifecycle>;

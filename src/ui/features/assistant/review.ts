import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { uuid, validEngineeringChoice, type AssistantSimulation } from "../../../shared/assistant-simulation.ts";

function destination(value: unknown): string | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("taskId" in value)) return null;
  return typeof value.taskId === "string" && uuid(value.taskId) ? value.taskId : null;
}

export function useReview(data: AssistantSimulation, visible: boolean, action: { current: number },
  check: () => Promise<AssistantSimulation | null>) {
  const sessionId = data.feedback?.sessionId;
  const choice = sessionId && validEngineeringChoice(data.engineering) ? data.engineering : null;
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, fail] = useState(false);

  useLayoutEffect(() => {
    setPending(false);
    if (!visible) fail(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [visible, sessionId, choice?.target, choice?.revision, choice?.mapping]);

  async function open() {
    if (!visible || !choice || request.current) return;
    const sequence = ++action.current;
    const controller = new AbortController();
    request.current = controller;
    const current = () => request.current === controller && sequence === action.current &&
      ui.assistantEnabled && ui.view === "assistant";
    setPending(true);
    fail(false);
    try {
      const result = await api("/api/assistant/open-review", {
        method: "POST", body: JSON.stringify({ version: 1, sessionId, choice }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
      });
      if (!current()) return;
      const taskId = destination(result);
      if (!taskId) throw new Error("invalid_review");
      const { navigate } = await import("@ui/app/router.js");
      if (current()) navigate("task", taskId);
    } catch {
      if (!current()) return;
      fail(true);
      await check();
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return { available: !!choice, choice, pending, failed, open };
}

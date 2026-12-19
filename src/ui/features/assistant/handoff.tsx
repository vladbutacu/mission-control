import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { uuid, type EngineeringChoice } from "../../../shared/assistant-simulation.ts";

type Operation = "preview" | "confirm" | "cancel";
type Preview = {
  state: "preview";
  confirmationId: string;
  intent: string;
  project: string;
  target: string;
  revision: number;
  workflowDigest: string;
  grant: string;
  verb: "review_feature";
};
type Result = Preview | { state: "recorded"; receiptId: string; intent: string } |
  { state: "clarify" | "cancelled" };

function digest(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function validate(value: unknown, operation: Operation, choice: EngineeringChoice, preview: Preview | null): Result {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const item = value as Result;
    const size = Object.keys(item).length;
    if (item.state === "clarify" && size === 1) return item;
    if (operation === "cancel" && item.state === "cancelled" && size === 1) return item;
    if (operation !== "cancel" && item.state === "recorded" && size === 3 && uuid(item.receiptId) &&
      digest(item.intent) && (operation === "preview" || item.intent === preview?.intent)) return item;
    if (operation === "preview" && item.state === "preview" && size === 9 && item.verb === "review_feature" &&
      uuid(item.confirmationId) && uuid(item.project) && uuid(item.grant) && digest(item.intent) &&
      digest(item.workflowDigest) && item.target === choice.target && item.revision === choice.revision) return item;
  }
  throw new Error("invalid_handoff");
}

export function Handoff({ choice, sessionId, check, action, fail }: {
  choice: EngineeringChoice;
  sessionId: string;
  check: () => Promise<unknown>;
  action: { current: number };
  fail: (failed: boolean) => void;
}) {
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const preview = result?.state === "preview" ? result : null;
  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  async function send(operation: Operation) {
    if (request.current || !uuid(sessionId) || (operation !== "preview" && !preview)) return;
    const controller = new AbortController();
    request.current = controller;
    const sequence = ++action.current;
    const current = () => request.current === controller && sequence === action.current &&
      ui.assistantEnabled && ui.view === "assistant";
    fail(false);
    setPending(true);
    try {
      const value = await api("/api/assistant/handoff", {
        method: "POST",
        body: JSON.stringify({ version: 1, sessionId, choice, operation, verb: "review_feature",
          confirmationId: preview?.confirmationId, preview: operation === "confirm" ? preview : undefined }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
      });
      if (current()) setResult(validate(value, operation, choice, preview));
    } catch {
      if (!current()) return;
      setResult(null);
      fail(true);
      await check();
    } finally {
      if (request.current === controller) {
        if (!current()) setResult(null);
        request.current = null;
        setPending(false);
      }
    }
  }

  return <section aria-label="Engineering handoff">
    {preview ? <>
      <h2>Code Feature · Review</h2>
      <small>Project {preview.project}</small>
      <small>Task {preview.target} · Revision {preview.revision}</small>
      <small>Reviewed workflow SHA-256 <code>{preview.workflowDigest}</code></small>
      <p>Save a local dry run? This leaves the task and approvals unchanged. No code runs.</p>
      <div class="buttons">
        <button disabled={pending} onClick={() => void send("confirm")}>Confirm dry run</button>
        <button disabled={pending} onClick={() => void send("cancel")}>Cancel</button>
      </div>
    </> : result?.state === "recorded" ?
      <p role="status">Local dry run recorded. Receipt {result.receiptId}</p> :
      <button disabled={pending} onClick={() => void send("preview")}>Preview handoff</button>}
    <small role="status">{pending ? "Checking handoff…" : preview ? "Ready to confirm a local dry run." :
      result?.state === "cancelled" ? "Dry run cancelled." : ""}</small>
    {result?.state === "clarify" && <p role="status">Which review did you mean?</p>}
  </section>;
}

import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import type { AutomationReply, Grant, ConsentReceipt } from "../../../shared/assistant-automation.ts";
import type { AssistantSimulation } from "../../../shared/assistant-simulation.ts";

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function validGrant(grant: Grant) {
  return text(grant?.authority) && Number.isSafeInteger(grant.revision) && grant.revision > 0
    && Number.isFinite(grant.expiresAt) && Number.isFinite(new Date(grant.expiresAt).getTime())
    && grant.maxActive === 1 && ["weekdays", "daily"].includes(grant.days) && text(grant.revoke);
}

function valid(reply: AutomationReply | null): reply is AutomationReply {
  if (!reply) return false;
  if (reply.kind === "unsupported") return text(reply.reason);
  if (!text(reply.continuation)) return false;
  if (reply.kind === "clarify") return text(reply.question);
  if (reply.kind !== "preview" || reply.draft?.version !== 1 || reply.draft.enabled !== false) return false;
  const c = reply.consent;
  if (c !== undefined && !(c?.kind === "approval_required" && text(c.reason))
    && !(c?.kind === "confirm" && text(c.confirmationId) && validGrant(c.grant))) return false;
  const p = reply.draft?.preview;
  return !!p && [p.source, p.trigger, p.condition, p.action, p.scope, p.coverage].every(text)
    && Array.isArray(p.runs) && p.runs.length === 3 && p.runs.every(text);
}

export function useAutomation(data: AssistantSimulation, available: boolean, check: () => Promise<AssistantSimulation | null>) {
  const sessionId = data.feedback?.sessionId;
  const choice = data.engineering;
  const [planning, plan] = useState(false);
  const [message, type] = useState("");
  const [reply, show] = useState<AutomationReply | null>(null);
  const [pending, wait] = useState(false);
  const [failed, fail] = useState(false);
  const [active, activate] = useState<Grant | null>(null);
  const [status, report] = useState<"" | "refused" | "revoked" | "unknown">("");
  const [uncertain, markUncertain] = useState(false);
  const [deciding, decide] = useState(false);
  const request = useRef<AbortController | null>(null);

  function cancel() {
    request.current?.abort();
    request.current = null;
    report("");
    decide(false);
    plan(false);
    type("");
    show(null);
    wait(false);
    fail(false);
  }
  useLayoutEffect(() => {
    cancel();
    return () => request.current?.abort();
  }, [available, sessionId, choice?.target, choice?.revision, choice?.mapping]);

  useLayoutEffect(() => {
    const reminder = data.reminder;
    activate(reminder && validGrant(reminder) ? reminder : null);
    markUncertain(false);
  }, [sessionId, choice?.target, choice?.revision, choice?.mapping, data.reminder]);

  async function consent(operation: "confirm" | "refuse" | "revoke", closing = false) {
    if (!available || !planning || request.current || (!closing && message.trim())) return;
    const offer = reply?.kind === "preview" ? reply.consent : undefined;
    const grant = operation === "revoke" ? active : offer?.kind === "confirm" ? offer.grant : null;
    if (!grant) return;
    const controller = new AbortController();
    request.current = controller;
    decide(true);
    report("");
    fail(false);
    try {
      const result = await api<ConsentReceipt>("/api/assistant/automation/consent", {
        method: "POST",
        body: JSON.stringify({ version: 1, sessionId, choice, operation,
          ...(operation === "revoke" ? { grant } : { preview: reply }) }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
      });
      if (request.current !== controller) return;
      const expected = { confirm: "active", refuse: "refused", revoke: "revoked" } as const;
      if (!result || (operation !== "revoke" && (offer?.kind !== "confirm" || result.confirmationId !== offer.confirmationId))
        || result.state !== expected[operation] || !validGrant(result.grant)
        || Object.entries(grant).some(([key, value]) => result.grant[key as keyof Grant] !== value)) {
        throw new Error("invalid_receipt");
      }
      if (operation !== "refuse" && data.lifecycle !== undefined) {
        await check();
        if (request.current !== controller) return;
      }
      if (operation !== "refuse") markUncertain(false);
      if (operation === "confirm") activate(grant);
      if (operation === "revoke") activate(null);
      report(result.state === "active" ? "" : result.state);
    } catch {
      if (request.current !== controller) return;
      if (operation !== "refuse") markUncertain(true);
      report("unknown");
      await check();
    } finally {
      if (request.current === controller) {
        request.current = null;
        decide(false);
        show(null);
        if (closing) cancel();
      }
    }
  }

  async function submit() {
    if (!available || !planning || !message.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const continuation = reply && "continuation" in reply ? reply.continuation : undefined;
    report("");
    wait(true);
    fail(false);
    show(null);
    try {
      const result = await api<AutomationReply>("/api/assistant/automation", {
        method: "POST", body: JSON.stringify({ version: 1, sessionId, choice, message: message.trim(), continuation }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
      });
      if (request.current !== controller) return;
      if (!valid(result)) throw new Error("invalid_preview");
      show(result);
      type("");
    } catch {
      if (request.current !== controller) return;
      fail(true);
      await check();
    } finally {
      if (request.current === controller) {
        request.current = null;
        wait(false);
      }
    }
  }

  function close() {
    if (reply?.kind === "preview" && reply.consent?.kind === "confirm") return consent("refuse", true);
    cancel();
  }

  return { managed: data.lifecycle !== undefined, state: data.lifecycle?.state, planning, start: () => plan(true), cancel: close, message, type, submit, pending: pending || deciding, reply, failed, consent, active, status, deciding, uncertain };
}

function Authority({ grant, managed }: { grant: Grant; managed: boolean }) {
  return <div style={{ overflowWrap: "anywhere" }}>
    {!managed && <p>Authority {grant.authority} · Revision {grant.revision}</p>}
    <p>Private Inbox · {grant.days} · Up to {grant.maxActive} active reminder</p>
    <p>Expires {new Date(grant.expiresAt).toISOString()} (simulation)</p>
    <p>Simulation only. No messages will be sent.</p>
    <p>{grant.revoke}</p>
  </div>;
}

export function AutomationResult(props: ReturnType<typeof useAutomation>) {
  const { active, status, deciding, consent, pending, message } = props;
  return <>
    {active && <section aria-label="Reminder receipt" aria-live="polite">
      <h2>{props.uncertain ? "Last confirmed reminder" : props.state && props.state !== "active" ? "Reminder permission" : "Reminder active"}</h2>
      <Authority managed={props.managed} grant={active} />
      <button type="button" disabled={pending || !!message.trim()} onClick={() => consent("revoke")}>Revoke reminder</button>
    </section>}
    {status === "unknown" && <p role="alert">Couldn’t verify the reminder status. Request a fresh preview.</p>}
    {status === "refused" && <p role="status">Activation refused</p>}
    {status === "revoked" && <p role="status">Reminder revoked</p>}
    {deciding ? <p role="status">Checking reminder…</p> : <Preview {...props} />}
  </>;
}

function Preview({ reply, failed, pending, consent, message, active, managed }: ReturnType<typeof useAutomation>) {
  if (failed) return <p role="alert">Couldn’t verify the preview. Start a new request.</p>;
  if (pending) return <p role="status">Preparing preview…</p>;
  if (!reply) return null;
  if (reply.kind !== "preview") return <p role="status">{reply.kind === "clarify" ? reply.question : reply.reason}</p>;
  const p = reply.draft.preview;
  return <section aria-label="Automation preview" aria-live="polite">
    <h2>Automation preview · Inactive</h2>
    <dl>{Object.entries({
      Source: p.source, Trigger: p.trigger, Condition: p.condition, Action: p.action, Scope: managed ? "Your linked review in the enrolled project" : p.scope, Coverage: p.coverage
    }).map(([label, value]) => <div key={label}><dt><b>{label}</b></dt><dd>{value}</dd></div>)}</dl>
    <h3>Next three runs</h3>
    <ol>{p.runs.map(run => <li key={run}>{run}</li>)}</ol>
    {reply.consent?.kind === "approval_required" && <p>Approval required. {reply.consent.reason}</p>}
    {reply.consent?.kind === "confirm" && <>
      {active && !managed && <p>Replaces revision {active.revision} when confirmed.</p>}
      <Authority managed={managed} grant={reply.consent.grant} />
      <div class="buttons">
        <button type="button" disabled={!!message.trim()} onClick={() => consent("confirm")}>Confirm activation</button>
        <button type="button" disabled={!!message.trim()} onClick={() => consent("refuse")}>Refuse activation</button>
      </div>
    </>}
  </section>;
}

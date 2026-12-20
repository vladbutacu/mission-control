import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog, EditField } from "../../../shared/components/edit-dialog.js";
import type { RecordPage, RecordEdit, RecordItem } from "../../../../assistant/service/memory/records.ts";
import type { EditReview } from "../../../../assistant/service/record-controls.ts";
import type { ReaderSnapshot, RecordControl } from "./session.js";
import { description, type InboxRow } from "./memory.js";
import { confirmation, Consequences, RecordDetail } from "./record-detail.js";

type Props = { snapshot: ReaderSnapshot; control: RecordControl; context?: InboxRow };
type Filter = { subject?: string; target?: number };
type View = { older: boolean; source: string; filter: Filter; page: RecordPage; expires: number };
type Draft = { source: string; account: string; target: number; subject: string; original: RecordItem["assertion"]; value: string };
const expired = "Review expired. Review the change again.";
const titles = { clear: "Clear history?", forget: "Forget this item?", stop: "Stop tracking?", correct: "Review correction" };

function count(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function validAssertion({ assertion }: RecordItem) {
  switch (assertion.kind) {
    case "fact":
    case "preference": return text(assertion.attribute) && text(assertion.value);
    case "quote":
    case "tentative": return text(assertion.speaker) && text(assertion.text);
    case "commitment": return assertion.owner === "user" && ["open", "complete", "abandoned"].includes(assertion.status);
    default: return false;
  }
}

function expiry(page: RecordPage, started: number) {
  if (!text(page.account) || !count(page.revision) || !count(page.history) || !count(page.saved) ||
      !page.validFor || !count(page.validFor) || !Array.isArray(page.rows) || page.rows.length > 12) return 0;
  let expires = started + Math.min(page.validFor, 300000);
  for (const row of page.rows) {
    if (!text(row.subject) || !validAssertion(row) || !row.revision || !count(row.revision) || !Number.isFinite(new Date(row.from).getTime()) ||
        !Number.isFinite(new Date(row.learnedAt).getTime()) || !Array.isArray(row.origins) || !Array.isArray(row.links) ||
        row.origins.some(origin => !["mailbox", "primary", "family"].includes(origin)) ||
        row.links.some(link => !text(link.subject) || !count(link.revision) || !link.revision ||
          !["supports", "requires", "contradicts"].includes(link.kind)) ||
        (row.reason !== undefined && !text(row.reason)) || (row.nextStep !== undefined && !text(row.nextStep)) ||
        (row.due && !(row.due.from < row.due.until && Number.isFinite(new Date(row.due.from).getTime()) &&
          Number.isFinite(new Date(row.due.until).getTime())))) return 0;
    if (row.expiresAt !== undefined) expires = Math.min(expires, row.expiresAt);
  }
  return expires;
}

function matches(review: EditReview, page: RecordPage, edit: RecordEdit) {
  const { impact } = review;
  const target = edit.action === "clear" ? undefined : page.rows.find(row => row.revision === edit.target);
  return text(review.review) && review.account === page.account && review.revision === page.revision &&
    review.action === edit.action && review.expiresAt > Date.now() && count(review.expiresAt) &&
    JSON.stringify(review.target) === JSON.stringify(target) && review.value === (edit.action === "correct" ? edit.value : undefined) &&
    !!impact && [impact.checks, impact.details, impact.history, impact.kept, impact.reminders, impact.sources].every(count) &&
    impact.history + impact.details > 0;
}

export function Records({ snapshot, control, context }: Props) {
  const sources = snapshot.sources?.filter(row => row.state === "active") ?? [];
  const [open, show] = useState(false);
  const [view, display] = useState<View | null>(null);
  const [editing, edit] = useState<RecordItem | null>(null);
  const [value, change] = useState("");
  const [preview, present] = useState<EditReview | null>(null);
  const [message, report] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const generation = useRef(0);
  const pending = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const draft = useRef<Draft | null>(null);
  const subject = context?.memory?.subject ?? context?.decision?.commitment?.subject ??
    (context?.followUp ? context.title : undefined);
  const filter = subject ? { subject } : {};

  function cancel(token: string | null) {
    if (token) void control({ op: "cancel", review: token }).catch(() => {});
  }

  function invalidate() {
    generation.current++;
    cancel(pending.current);
    pending.current = null;
  }

  function reset(keepDraft = false) {
    if (!keepDraft) draft.current = null;
    invalidate();
    present(null);
    edit(null);
    change("");
    fail("");
    wait(false);
    report("");
  }

  function unavailable() {
    reset();
    display(null);
    fail("Couldn’t verify this change. Reload memory to check the latest details.");
  }

  async function load(source: string, selection: Filter, before?: number, notice = "", recovery?: string) {
    reset(recovery !== undefined);
    display(null);
    wait(true);
    const turn = generation.current;
    const started = Date.now();
    try {
      const result = await control({ op: "list", source, ...selection, ...(before && view ? { before, revision: view.page.revision } : {}) });
      if (turn !== generation.current) return;
      if (result?.kind !== "page" || (before && (view?.page.revision !== result.revision || view.page.account !== result.account))) {
        return unavailable();
      }
      const expires = expiry(result, started);
      if (!(expires > Date.now()) || result.rows.some(row =>
        (selection.subject && row.subject !== selection.subject) || (selection.target && row.revision !== selection.target))) {
        return unavailable();
      }
      const saved = draft.current;
      if (saved) {
        const row = result.rows.find(item => item.revision === saved.target);
        if (source !== saved.source || result.account !== saved.account || !row || row.subject !== saved.subject ||
            JSON.stringify(row.assertion) !== JSON.stringify(saved.original)) return unavailable();
        edit(row);
        change(saved.value);
        fail(recovery ?? "");
      }
      display({ older: before !== undefined, source, filter: selection, page: result, expires });
      report(notice);
      wait(false);
    } catch { if (turn === generation.current) unavailable(); }
  }

  function start() {
    show(true);
    if (sources.length === 1) void load(sources[0]!.ref, filter);
    else { reset(); display(null); }
  }

  function refresh(recovery = "") {
    const saved = draft.current;
    if (saved && !sources.some(row => row.ref === saved.source)) draft.current = null;
    if (document.hidden) { reset(true); display(null); }
    else if (draft.current) void load(draft.current.source, { target: draft.current.target }, undefined, "", recovery);
    else start();
  }

  function close() {
    reset();
    display(null);
    show(false);
  }

  useLayoutEffect(() => {
    if (open && !sources.length) close();
    else if (open) refresh();
    return invalidate;
  }, [snapshot, context?.id, context?.revision]);

  useLayoutEffect(() => {
    function visibility() {
      if (open) refresh();
    }
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [snapshot, open, context?.id, context?.revision]);

  useLayoutEffect(() => {
    if (!view) return;
    const timeout = setTimeout(() => {
      if (draft.current || Date.now() >= view.expires) refresh(preview ? expired : "");
      else {
        reset();
        fail(expired);
      }
    }, Math.max(0, Math.min(view.expires, preview?.expiresAt ?? Infinity) - Date.now()));
    return () => clearTimeout(timeout);
  }, [view, preview]);

  useLayoutEffect(() => {
    if (!open || busy) return;
    if (preview) {
      const dialog = heading.current?.closest("dialog");
      if (dialog && dialog.scrollHeight > dialog.clientHeight) {
        heading.current?.focus({ preventScroll: true });
        dialog.scrollTop = 0;
      } else dismiss.current?.focus();
    } else if (editing) input.current?.focus();
    else heading.current?.focus();
  }, [open, editing, preview, view, busy, error]);

  function retryReview(reason: string) {
    if (draft.current) refresh(reason);
    else unavailable();
  }

  async function review(edit: RecordEdit) {
    if (!view || busy || preview) return;
    if (Date.now() >= view.expires) return retryReview(expired);
    const turn = ++generation.current;
    wait(true);
    fail("");
    try {
      const result = await control({ op: "preview", source: view.source, revision: view.page.revision, edit });
      if (result?.kind === "preview") {
        if (turn !== generation.current) return cancel(result.review);
        pending.current = result.review;
        if (Date.now() < view.expires && matches(result, view.page, edit)) {
          present(result);
          wait(false);
          return;
        }
      }
    } catch { /* Reopen only from a new projection. */ }
    if (turn === generation.current) retryReview("Couldn’t open the review. Check your correction and try again.");
  }

  async function confirm() {
    if (!preview || !view || busy || pending.current !== preview.review) return;
    if (Date.now() >= Math.min(preview.expiresAt, view.expires)) return retryReview(expired);
    const turn = ++generation.current;
    pending.current = null;
    draft.current = null;
    wait(true);
    try {
      const result = await control({ op: "confirm", review: preview.review });
      if (turn !== generation.current) return;
      if (result?.kind !== "receipt" || result.action !== preview.action || !count(result.revision) ||
          result.revision <= preview.revision) return unavailable();
      if (result.action === "clear" || result.action === "forget") return close();
      void load(view.source, filter, undefined, result.action === "correct" ? "Correction saved." : "Tracking stopped.");
    } catch { if (turn === generation.current) unavailable(); }
  }

  if (!sources.length) return null;
  const page = view?.page;
  const filtered = view?.filter.subject || view?.filter.target;
  const destructive = preview?.action === "forget" || preview?.action === "clear";
  return <div class="source-manager records">
    <button type="button" onClick={start}>{context ? "Inspect memory" : "Memory"}</button>
    <EditDialog open={open} readOnly busy={busy} title={preview ? titles[preview.action] : editing ? "Correct detail" : "Memory"}
      onClose={close}>
      {open && <>
        <h3 ref={heading} data-autofocus tabIndex={-1}>{page?.account ?? (busy ? "Loading memory…" : error ? "Memory unavailable" : "Choose an account")}</h3>
        {message && <p role="status">{message}</p>}
        {error && <p role="alert">{error}</p>}
        {!view ? !busy && (error ? <button type="button" onClick={start}>Reload memory</button> :
          <div class="source-actions source-choices">{sources.map(row =>
            <button type="button" key={row.ref} onClick={() => void load(row.ref, filter)}>{row.label}</button>)}</div>) :
          preview ? <Consequences preview={preview} /> :
          editing ? <>
            <p>{description(editing.subject, editing.assertion)}</p>
            <EditField label="New value" htmlFor="record-value">
              <input ref={input} id="record-value" autoComplete="off" spellcheck={false} maxLength={1024} value={value}
                disabled={busy} onInput={event => {
                  draft.current = { source: view.source, account: view.page.account, target: editing.revision,
                    subject: editing.subject, original: editing.assertion, value: event.currentTarget.value };
                  change(event.currentTarget.value);
                }} />
            </EditField>
          </> : <>
            {filtered && <button type="button" onClick={() => void load(view.source, {})}>All memory</button>}
            {view.page.rows.length ? <ul class="memory-evidence">{view.page.rows.map(row =>
              <RecordDetail key={row.revision} row={row} correct={old => { reset(); edit(row); change(old); }}
                review={action => void review(action)} inspect={target => void load(view.source, { target })} />)}</ul> :
              <p>No current details{filtered ? " for this item" : ""}.</p>}
            {view.page.next && <button type="button" onClick={() => void load(view.source, view.filter, view.page.next)}>Older</button>}
            {view.older && <button type="button" onClick={() => void load(view.source, view.filter)}>Latest</button>}
            {!filtered && view.page.history > 0 && <div class="source-actions">
              <button type="button" class="danger" disabled={busy}
                onClick={() => void review({ action: "clear" })}>Clear history</button>
            </div>}
          </>}
        {(editing || preview) && <div class="source-actions">
          <button type="button" ref={dismiss} disabled={busy} onClick={() => reset()}>Cancel</button>
          {preview ? <button type="button" disabled={busy} class={destructive ? "apply danger" : "apply"}
            onClick={() => void confirm()}>{confirmation[preview.action]}</button> :
            editing && <button type="button" class="apply" disabled={busy || !value.trim() ||
              ("value" in editing.assertion && value.trim() === editing.assertion.value.trim())}
            onClick={() => void review({ action: "correct", target: editing.revision, value: value.trim() })}>Review correction</button>}
        </div>}
        {busy && <small role="status">Checking…</small>}
        {sources.length > 1 && view && !editing && !preview && <div class="source-actions source-nav">
          <button type="button" onClick={start}>Accounts</button>
        </div>}
      </>}
    </EditDialog>
  </div>;
}

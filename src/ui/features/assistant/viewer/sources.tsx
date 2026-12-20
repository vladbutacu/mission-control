import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import { EditRow } from "../../../shared/components/edit-row.js";
import type { Preview, SourceRow } from "../../../../assistant/service/source-controls.ts";
import type { Control } from "./session.js";

const statuses = {
  active: "Active", paused: "Paused", disconnected: "Disconnected · Locked",
  deleting: "Removal pending", removed: "Removal verified",
};
const actions = {
  gmail: ["Allow Gmail", "Confirm access"],
  primary: ["Allow primary calendar", "Confirm access"],
  family: ["Allow family calendar", "Confirm access"],
  revoke: ["Revoke access", "Confirm revocation"],
  pause: ["Pause", "Confirm pause"],
  resume: ["Resume", "Confirm resume"],
  disconnect: ["Disconnect", "Confirm disconnect"],
  purge: ["Remove local data", "Confirm removal"],
} as const;
type Action = keyof typeof actions;
type Props = { rows: SourceRow[]; control: Control };

function accessLabel({ google }: SourceRow) {
  if (!google) return "";
  if (google.reauthorize) return "Reauthorize";
  const calendar = google.calendar === "primary" ? "Primary calendar" : google.calendar === "family" ? "Family calendar" : "";
  return [google.gmail && "Gmail", calendar].filter(Boolean).join(" · ") || "No access";
}

function danger(action: Action) {
  return action === "purge" || action === "disconnect" || action === "revoke";
}

function Receipt({ item }: { item: SourceRow }) {
  return <div class="edit-row source-receipt" role="status" tabIndex={-1}>
    <span class="edit-row-label">{item.label}</span>
    <span class="edit-row-hint">{item.cleanupBlocked ?
      "Removal blocked. Sam couldn’t verify cleanup. Data stays locked. Restart Sam to retry." :
      statuses[item.state]}</span>
  </div>;
}

export function Sources({ rows, control }: Props) {
  const id = useId();
  const description = id + "-account " + id + "-effect";
  const [open, show] = useState(false);
  const [permissions, showPermissions] = useState(false);
  const [ref, select] = useState("");
  const [pending, review] = useState<(Preview & { action: Action }) | null>(null);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const focus = useRef<HTMLDivElement>(null);
  const serial = useRef(0);
  const position = useRef(0);
  const row = rows.find(entry => entry.ref === ref);

  function reset() {
    serial.current++;
    if (pending) void control({ op: "cancel", review: pending.review }).catch(() => {});
    review(null);
    wait(false);
    fail("");
  }

  useLayoutEffect(() => {
    if (!row) showPermissions(false);
    if (ref && !row) {
      reset();
      select("");
    }
    if (open && focus.current) {
      const target = row ? focus.current.querySelector<HTMLElement>(pending ? ".source-actions button" : "h3")
        : focus.current.querySelectorAll<HTMLElement>(".edit-row-btn, .source-receipt")[position.current];
      target?.focus();
    }
  }, [open, row?.ref, pending, permissions, rows[position.current]?.ref]);
  useLayoutEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      reset();
      fail("Review expired. Choose the change again.");
    }, Math.max(0, pending.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pending]);

  async function apply(action: Action) {
    if (!row || busy) return;
    const id = ++serial.current;
    wait(true);
    fail("");
    try {
      const result = await control(pending ? { op: "confirm", review: pending.review }
        : { op: "preview", ref: row.ref, action });
      if (id !== serial.current) return;
      if (result) review({ ...result, action });
      else { review(null); select(""); }
    } catch {
      if (id === serial.current) {
        review(null);
        fail("Couldn’t verify this change. Check the source status before trying again.");
      }
    } finally { if (id === serial.current) wait(false); }
  }

  function button(action: Action) {
    return <button type="button" class={danger(action) ? "danger" : row?.google ? "" : "apply"} disabled={busy} onClick={() => void apply(action)}>{actions[action][0]}</button>;
  }

  return <div class="source-manager">
    <button type="button" onClick={() => show(true)}>Manage sources</button>
    <EditDialog open={open} title="Sources" readOnly error={error}
      onClose={() => { reset(); select(""); show(false); }}>
      <div class="source-list" ref={focus}>
        {!open ? null : row ? <>
          <h3 id={id + "-account"} tabIndex={-1}>{row.label}</h3>
          <span role="status">{row.google ? "Simulated Google · " + accessLabel(row) : statuses[row.state]}</span>
          {pending ? <>
            <p id={id + "-effect"}>{pending.effect}</p>
            <div class="source-actions">
              <button type="button" aria-describedby={description} disabled={busy} onClick={reset}>Cancel</button>
              <button class={danger(pending.action) ? "apply danger" : "apply"}
                type="button" aria-describedby={description} disabled={busy} onClick={() => void apply(pending.action)}>
                {actions[pending.action][1]}
              </button>
            </div>
          </> : permissions && row.google ? <div class="source-actions source-choices">
            {!row.google.gmail && button("gmail")}
            {row.google.calendar !== "primary" && button("primary")}
            {row.google.calendar !== "family" && button("family")}
            {(row.google.gmail || row.google.calendar) && button("revoke")}
          </div> : <div class={row.google ? "source-actions source-choices" : "source-actions"}>
            {row.google && <button type="button" onClick={() => showPermissions(true)}>Permissions</button>}
            {row.state === "active" && button("pause")}
            {row.state === "paused" && button("resume")}
            {(row.state === "active" || row.state === "paused") && button("disconnect")}
            {row.state === "disconnected" && button("purge")}
          </div>}
        </> : rows.map((item, index) => item.state === "removed" || item.state === "deleting" ?
          <Receipt key={item.ref} item={item} /> :
          <EditRow key={item.ref} label={item.label} hint={item.google ? "Simulated Google · " + accessLabel(item) : statuses[item.state]} hintId={id + "-state-" + index}
            onOpen={() => { position.current = index; select(item.ref); }} />)}
        {busy && <span role="status">Checking…</span>}
      </div>
      {row && <div class="source-actions source-nav">
        {permissions
          ? <button type="button" onClick={() => { reset(); showPermissions(false); }}>Back to account</button>
          : <button type="button" onClick={() => { reset(); select(""); }}>All sources</button>}
      </div>}
    </EditDialog>
  </div>;
}

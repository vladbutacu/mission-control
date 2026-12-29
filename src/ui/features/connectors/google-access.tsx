import { GmailReplyAccess } from "./gmail-reply-access.js";
import { CalendarMoveAccess } from "./calendar-move-access.js";
import { useEffect, useState } from "preact/hooks";
import type { GoogleAccount, GoogleCalendar, GoogleSettings } from "../../../shared/google-connectors.ts";
import { api } from "@ui/data/api.js";
import { toast, errorToast } from "@ui/overlays/toast.js";
import { EditDialog, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow } from "@ui/shared/components/edit-row.js";

const checkLabel = {
  checking: "Checking for changes", current: "Up to date", delayed: "Checks delayed", gap: "Some changes may be missing"
};

type AccessProps = {
  account: GoogleAccount;
  sam: GoogleSettings["sam"];
  refresh: () => Promise<void>;
};

export function GoogleAccess(props: AccessProps & { initiallyOpen?: boolean }) {
  const { account } = props;
  const [open, setOpen] = useState(!!props.initiallyOpen);
  const count = account.calendars.length;
  const monitoring = account.shared && !account.reconnect && account.monitoring;
  useEffect(() => {
    if (!monitoring || open) return;
    const timer = setTimeout(() => void props.refresh(), monitoring.state === "checking" ? 3000 : 60_000);
    return () => clearTimeout(timer);
  }, [open, monitoring, props.refresh]);
  const scope = account.providerId !== "gmail" ? `${count} calendar${count === 1 ? "" : "s"} selected`
    : account.replyAccess !== "connected" ? "Read-only mail"
    : account.replyVerification === "verified" ? "Mailbox verified"
    : account.replyVerification === "unconfirmed" ? "Test reply unconfirmed" : "Verify mailbox";
  const status = monitoring && checkLabel[monitoring.state];
  const checked = monitoring && monitoring.checkedAt != null
    ? new Date(monitoring.checkedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "";
  return (
    <>
      <EditRow label="Access" value={account.shared ? "Shared with Sam" : "Private"}
        hintId={`google-access-${account.id}`}
        hint={monitoring ? `${account.replyAccess === "connected" ? scope + " · " : ""}${status}${checked ? " · Last checked " + checked : ""}` : scope}
        onOpen={() => setOpen(true)} />
      {open && <AccessDialog key={JSON.stringify([account.id, account.shared, !!account.reconnect, !!monitoring, props.sam?.id,
        account.calendars.map(row => row.id)])} {...props} close={() => setOpen(false)} />}
    </>
  );
}

function AccessDialog({ account, sam, refresh, close }: AccessProps & { close: () => void }) {
  const path = `/api/connectors/google/accounts/${encodeURIComponent(account.id)}`;
  const calendar = account.providerId === "google-calendar";
  const [options, setOptions] = useState<GoogleCalendar[] | null>(null);
  const [ids, setIds] = useState(account.calendars.map(row => row.id));
  const [share, setShare] = useState(account.shared);
  const monitored = account.shared && !!account.monitoring;
  const [monitor, setMonitor] = useState(monitored);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = ids.length !== account.calendars.length || account.calendars.some(row => !ids.includes(row.id));
  const dirty = monitor !== monitored || changed || share !== account.shared;

  useEffect(() => {
    if (!calendar || account.reconnect) return;
    void api<GoogleCalendar[]>(`${path}/calendars`).then(rows => {
      if (!rows) throw new Error();
      setOptions(rows);
      const available = new Set(rows.map(row => row.id));
      setIds(previous => previous.filter(id => available.has(id)));
      if (account.calendars.some(row => !available.has(row.id))) {
        setShare(false);
        setMonitor(false);
      }
    }).catch(() => setError("Could not load calendars. Close and reopen Access to retry."));
  }, [calendar, path, account.reconnect, account.calendars]);

  async function submit(disconnect: boolean) {
    setBusy(true);
    try {
      if (disconnect) {
        const result = await api<{ revocation: string }>(path, { method: "DELETE" });
        if (result?.revocation === "local") toast("Disconnected here. Another connector still uses this Google account.");
        else if (result?.revocation !== "revoked") errorToast("Disconnected here. Check access in your Google account to confirm revocation.");
        else toast("Account disconnected.");
      } else {
        const enabled = share && !!sam && (!calendar || !!ids.length);
        await api(path, { method: "PATCH", body: JSON.stringify({
          ...(calendar ? { calendarIds: ids } : {}), share: enabled, ...(enabled ? { target: sam.id } : {}),
          ...(monitored || monitor ? { monitor: enabled && monitor } : {})
        }) });
      }
      close();
      await refresh();
    } catch {
      setError(disconnect ? "Could not disconnect the account." : "Could not save access. Check the selection and retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog open title="Access" description={account.email} busy={busy} dirty={dirty} error={error}
      readOnly={!!account.reconnect || (!calendar && !sam && !account.shared)}
      onClose={close} onSubmit={() => dirty ? submit(false) : close()}
      destructive={{ label: "Disconnect…", confirmText: `Disconnect ${account.email} from ${calendar ? "Google Calendar" : "Gmail"}?`,
        confirmLabel: "Disconnect", onConfirm: () => submit(true) }}>
      {calendar && !account.reconnect && (
        <EditGroup title="Calendars">
          {!options ? !error && <span role="status">Loading calendars…</span> : !options.length ? "No readable calendars." :
            options.map(row => (
              <label key={row.id} class="connector-project-choice">
                <input type="checkbox" checked={ids.includes(row.id)} disabled={busy}
                  onChange={event => {
                    const next = event.currentTarget.checked ? [...ids, row.id] : ids.filter(id => id !== row.id);
                    setIds(next);
                    setShare(false);
                    setMonitor(false);
                  }} />
                <span>{row.label}{row.primary ? " (primary)" : ""}</span>
                {account.monitoring?.calendars?.filter(check => check.id === row.id).map(check =>
                  <span key={check.id} class="edit-row-hint">{checkLabel[check.state]}</span>)}
                {options.some(other => other.id !== row.id && other.label === row.label) &&
                  <span class="edit-row-hint">{row.id}</span>}
              </label>
            ))}
        </EditGroup>
      )}
      {!calendar && !account.reconnect && <GmailReplyAccess account={account} refresh={refresh} />}
      {calendar && !account.reconnect && <CalendarMoveAccess account={account} refresh={refresh} />}
      {!account.reconnect && (sam || account.shared) && (
        <EditGroup title="Sam">
          <label class="connector-project-choice">
            <input type="checkbox" checked={share} disabled={busy || (calendar && !options) || (!sam && !share) || (calendar && !ids.length)}
              onChange={event => {
                setShare(event.currentTarget.checked);
                setMonitor(false);
              }} />
            <span>Allow Sam to read {calendar ? "selected calendars" : "mail"}</span>
            {sam && <span class="edit-row-hint">{sam.model} · {sam.destination}</span>}
          </label>
          {share && sam && (
            <label class="connector-project-choice">
              <input type="checkbox" name="monitor" checked={monitor} disabled={busy || (calendar && !options && !monitor)}
                onChange={event => setMonitor(event.currentTarget.checked)} />
              <span>Monitor changes in the background</span>
              <span class="edit-row-hint">Sam can review changes while Mission Control is running, even with Chat closed.</span>
            </label>
          )}
        </EditGroup>
      )}
    </EditDialog>
  );
}

import { useEffect, useRef, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { EditRowList, EditRowSwitch, FactRow } from "@ui/shared/components/edit-row.js";
import { MacosShortcuts } from "./macos-shortcuts.js";
import type { MacShortcutChange } from "../../../shared/macos-menu-shortcuts.ts";
import type { MacMenuAction, MacMenuStatus } from "../../../shared/macos-menu-settings.ts";

export function MacosSettings() {
  const [status, setStatus] = useState<MacMenuStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const mutating = useRef(false);
  const refreshStatus = useRef<() => void>(() => {});

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const refresh = () => {
      if (mutating.current) return;
      const current = ++generation.current;
      void api<MacMenuStatus>("/api/settings/macos", { signal: controller.signal }).then(value => {
        if (active && current === generation.current) {
          setStatus(value);
          setError("");
        }
      }).catch((failure: unknown) => {
        if (active && current === generation.current) setError((failure as Error).message);
      });
    };
    refreshStatus.current = refresh;
    refresh();
    window.addEventListener("focus", refresh);
    const interval = window.setInterval(() => { if (!document.hidden) refresh(); }, 15000);
    return () => { active = false; controller.abort(); refreshStatus.current = () => {}; window.clearInterval(interval); window.removeEventListener("focus", refresh); };
  }, []);

  useEffect(() => {
    if (!status?.shortcutsInitializing) return;
    const timer = window.setTimeout(() => refreshStatus.current(), 1000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function change(action: MacMenuAction) {
    mutating.current = true;
    ++generation.current;
    setBusy(true);
    setError("");
    try {
      setStatus(await api<MacMenuStatus>("/api/settings/macos", { method: "POST", body: JSON.stringify({ action }) }));
    } catch (failure) {
      setError((failure as Error).message);
      try { setStatus(await api<MacMenuStatus>("/api/settings/macos")); } catch { setStatus(null); }
    } finally { ++generation.current; mutating.current = false; setBusy(false); }
  }

  async function saveShortcut(change: MacShortcutChange) {
    mutating.current = true;
    ++generation.current;
    try {
      setStatus(await api<MacMenuStatus>("/api/settings/macos", { method: "POST", body: JSON.stringify({ action: "shortcut", ...change }) }));
    } catch (failure) {
      const refreshed = await api<MacMenuStatus>("/api/settings/macos").catch(() => null);
      if (refreshed) setStatus(refreshed);
      if (!refreshed?.shortcuts) setError((failure as Error).message);
      throw failure;
    } finally { ++generation.current; mutating.current = false; }
  }

  return (
    <EditRowList title="Menu bar">
      {!status && !error ? <div role="status">Loading menu bar status…</div> : null}
      {status?.reason ? <div role="status">{status.reason}</div> : null}
      {status?.available ? <>
        <div class="edit-row is-static">
          <span class="edit-row-main"><span class="edit-row-label">Menu bar companion</span><span class="edit-row-hint">Start at login</span></span>
          <EditRowSwitch label="Menu bar companion" checked={status.enabled} disabled={busy}
            onChange={enabled => void change(enabled ? "enable" : "disable")} />
        </div>
        <FactRow label="Status" value={status.running ? "Running" : "Stopped"} />
        {status.shortcuts ? <MacosShortcuts shortcuts={status.shortcuts} disabled={busy || !status.running} onSave={saveShortcut} /> :
          status.shortcutsInitializing ? <div role="status">Starting shortcut management…</div> :
          status.running ? <div role="status">To manage shortcuts, turn the companion off and on to update it.</div> : null}
        {!status.enabled && status.running ? <button type="button" class="button" disabled={busy} onClick={() => void change("disable")}>Stop companion</button> : null}
        {status.enabled && !status.running ? <button type="button" class="button" disabled={busy} onClick={() => void change("start")}>Start companion</button> : null}
      </> : null}
      {busy ? <div role="status">Updating companion…</div> : null}
      {error ? <div role="alert">{error}</div> : null}
    </EditRowList>
  );
}

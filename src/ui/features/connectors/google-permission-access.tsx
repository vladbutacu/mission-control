import { useEffect, useState } from "preact/hooks";
import type { GoogleAttempt } from "../../../shared/google-connectors.ts";
import { api } from "@ui/data/api.js";
import { EditGroup } from "@ui/shared/components/edit-dialog.js";

type Props = {
  title: string;
  path: string;
  connected: boolean;
  grantLabel: string;
  removeLabel: string;
  explanation: string;
  grantError: string;
  checkError: string;
  refresh: () => Promise<void>;
};

export function GooglePermissionAccess({ title, path, connected, grantLabel, removeLabel, explanation, grantError,
  checkError, refresh }: Props) {
  const [attempt, setAttempt] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  useEffect(() => {
    if (!attempt) return;
    let active = true;
    const pending = "/api/connectors/google/pending/" + encodeURIComponent(attempt.id);
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await api<GoogleAttempt>(pending);
        if (!active) return;
        if (result?.status === "pending") { timer = setTimeout(() => void poll(), 1500); return; }
        setAttempt(undefined);
        if (result?.status !== "connected") fail(grantError);
        await refresh();
      } catch {
        if (active) { fail(checkError); timer = setTimeout(() => void poll(), 3000); }
      }
    }
    timer = setTimeout(() => void poll(), 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt]);
  async function change() {
    setBusy(true); fail("");
    try {
      if (connected) {
        await api(path, { method: "DELETE" });
        await refresh();
      } else {
        const next = await api<{ id: string; url: string }>(path, { method: "POST", body: "{}" });
        if (!next || !next.url.startsWith("https://accounts.google.com/")) throw Error();
        setAttempt(next);
      }
    } catch { fail(grantError); }
    finally { setBusy(false); }
  }
  async function cancel() {
    if (!attempt) return;
    try { await api("/api/connectors/google/pending/" + encodeURIComponent(attempt.id), { method: "DELETE" }); }
    catch { fail("Could not cancel sign in."); return; }
    setAttempt(undefined);
  }
  return <EditGroup title={title}>
    {!connected && <span class="edit-row-hint">{explanation}</span>}
    {attempt ? <>
      <a class="btn" href={attempt.url} target="_blank" rel="noopener noreferrer">Continue with Google</a>
      <button type="button" class="btn" onClick={() => void cancel()}>Cancel sign in</button>
    </> : <button type="button" class="btn" disabled={busy} onClick={() => void change()}>
      {connected ? removeLabel : grantLabel}
    </button>}
    {error && <span role="alert">{error}</span>}
  </EditGroup>;
}

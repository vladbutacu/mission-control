import { GmailVerification } from "./gmail-verification.js";
import { useEffect, useState } from "preact/hooks";
import type { GoogleAccount, GoogleAttempt } from "../../../shared/google-connectors.ts";
import { api } from "@ui/data/api.js";
import { EditGroup } from "@ui/shared/components/edit-dialog.js";

export function GmailReplyAccess({ account, refresh }: { account: GoogleAccount; refresh: () => Promise<void> }) {
  const [attempt, setAttempt] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const path = "/api/connectors/google/accounts/" + encodeURIComponent(account.id) + "/reply";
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
        if (result?.status !== "connected") fail("Reply access was not granted.");
        await refresh();
      } catch {
        if (active) { fail("Could not check reply access."); timer = setTimeout(() => void poll(), 3000); }
      }
    }
    timer = setTimeout(() => void poll(), 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt]);
  async function change() {
    setBusy(true); fail("");
    try {
      if (account.replyAccess === "connected") {
        await api(path, { method: "DELETE" });
        await refresh();
      } else {
        const next = await api<{ id: string; url: string }>(path, { method: "POST", body: "{}" });
        if (!next || !next.url.startsWith("https://accounts.google.com/")) throw Error();
        setAttempt(next);
      }
    } catch { fail("Could not update reply access."); }
    finally { setBusy(false); }
  }
  async function cancel() {
    if (!attempt) return;
    try { await api("/api/connectors/google/pending/" + encodeURIComponent(attempt.id), { method: "DELETE" }); }
    catch { fail("Could not cancel sign in."); return; }
    setAttempt(undefined);
  }
  return <EditGroup title="Gmail replies">
    {account.replyAccess !== "connected" && <span class="edit-row-hint">Google will ask for permission to send mail from this account. You’ll review a test reply to yourself before enabling replies.</span>}
    {account.replyAccess === "connected" && <GmailVerification key={account.id} account={account} path={path} refresh={refresh} />}
    {attempt ? <>
      <a class="btn" href={attempt.url} target="_blank" rel="noopener noreferrer">Continue with Google</a>
      <button type="button" class="btn" onClick={() => void cancel()}>Cancel sign in</button>
    </> : <button type="button" class="btn" disabled={busy} onClick={() => void change()}>
      {account.replyAccess === "connected" ? "Remove reply access" : "Grant reply access"}
    </button>}
    {error && <span role="alert">{error}</span>}
  </EditGroup>;
}

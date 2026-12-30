import { verificationSubject } from "../../../shared/google-connectors.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import type { GoogleAccount, MailboxVerificationInput, MailboxVerificationResult } from "../../../shared/google-connectors.ts";
import { api } from "@ui/data/api.js";

export function GmailVerification({ account, path, refresh }: {
  account: GoogleAccount;
  path: string;
  refresh: () => Promise<void>;
}) {
  const [result, show] = useState<MailboxVerificationResult>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const pending = useRef(false);
  const preview = result?.state === "preview" ? result : undefined;
  const state = result?.state ?? account.replyVerification;
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => show({ state: "stale" }), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);

  async function decide(input: MailboxVerificationInput) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    fail("");
    if (input.action === "send") show({ state: "unconfirmed", ...(preview && { thread: preview.thread }) });
    try {
      const next = await api<MailboxVerificationResult>(path + "/verification", { method: "POST", body: JSON.stringify(input) });
      if (!next) throw Error();
      show(next);
      if (next.state !== "preview" && next.state !== "cancelled") {
        await refresh().catch(() => fail("Reopen Access to see the latest mailbox status."));
      }
    } catch {
      if (input.action === "cancel") show({ state: "cancelled" });
      else if (input.action === "preview") fail("Could not check this mailbox. Check Gmail access and try again.");
      else fail("Could not confirm the result. Check Gmail before trying anything else.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <div class="edit-field" aria-busy={busy} style={{ overflowWrap: "anywhere" }}>
    {preview ? <>
      <strong>Review test reply</strong>
      <span>From {preview.account}</span>
      <span>To {preview.to}</span>
      <a href={"https://mail.google.com/mail/u/?authuser=" + encodeURIComponent(preview.account) + "#all/" + encodeURIComponent(preview.thread)}
        target="_blank" rel="noopener noreferrer">{preview.subject}</a>
      <span class="edit-row-hint">Message</span>
      <span>{preview.body}</span>
      <span class="edit-row-hint">This sends one reply to yourself. You’ll approve each future reply separately.</span>
      <button type="button" class="btn btn-primary" disabled={busy} onClick={() => void decide({ action: "send", ref: preview.ref })}>Send test reply</button>
      <button type="button" class="btn" disabled={busy} onClick={() => void decide({ action: "cancel", ref: preview.ref })}>Cancel test</button>
    </> : state === "verified" ? <>
        <span role="status">Mailbox verified. Each reply needs your approval.</span>
        {result?.thread && <a href={"https://mail.google.com/mail/u/?authuser=" + encodeURIComponent(account.email) + "#all/" + encodeURIComponent(result.thread)}
          target="_blank" rel="noopener noreferrer">View reply in Gmail</a>}
      </>
      : state === "unconfirmed" ? <>
        <span role="status">{busy ? "Checking Gmail…" : "Submission unconfirmed. Check Gmail without sending again. If the reply is missing from Sent, remove reply access and grant it again to review a new test."}</span>
        <button type="button" class="btn" disabled={busy} onClick={() => void decide({ action: "reconcile" })}>Check Gmail</button>
      </> : <>
        <span role="status" class="edit-row-hint">{state === "no-thread"
          ? `In Gmail, send only yourself an email with the subject “${verificationSubject}”. Then check again.`
          : state === "rejected" ? "Gmail rejected the reply. Review a new test before sending."
          : state === "stale" ? "The preview expired or the thread changed. Review a new test."
          : "Review a test reply to yourself before enabling replies."}</span>
        <button type="button" class="btn" disabled={busy} onClick={() => void decide({ action: "preview" })}>
          {busy ? "Checking Gmail…" : state === "no-thread" ? "Check again" : "Verify mailbox"}
        </button>
      </>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

import { useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";

type Choice = "committed" | "retry";

export function JobReviewDecision({ id, token, recoveryDecision, onResolved }: {
  id: string; token: string; recoveryDecision?: Choice | undefined; onResolved: () => void;
}) {
  const [choice, setChoice] = useState<Choice | undefined>(recoveryDecision);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    if (!choice || !verified || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ status: string; decision?: Choice; token?: string }>(`/api/autonomy/reviews/${encodeURIComponent(id)}/resolve`, {
        method: "POST", body: JSON.stringify({ token, decision: choice, evidence: choice === "committed" ? "completed" : "no_effect" })
      });
      if (result?.status !== "resolved" || result.decision !== choice || result.token !== token) throw Error("Review remains pending.");
      onResolved();
    } catch {
      try {
        const current = await api<{ status: string; decision?: Choice; token?: string }>(`/api/autonomy/reviews/${encodeURIComponent(id)}`);
        if (current?.status === "resolved" && current.token === token) {
          if (current.decision === choice) { onResolved(); return; }
          if (current.decision) {
            const message = current.decision === "retry" ? "Another operator permitted a later retry."
              : "Another operator recorded completion.";
            setError(message);
            toast(message, { tone: "info", persistent: true });
            setChoice(undefined);
            setVerified(false);
            document.dispatchEvent(new Event("harness:refresh"));
            return;
          }
        }
      } catch { /* The outcome is still unknown. */ }
      setError("Could not confirm the decision. Refresh the review before trying again.");
      setChoice(undefined);
      setVerified(false);
      document.dispatchEvent(new Event("harness:refresh"));
    } finally { setBusy(false); }
  }
  function select(value: Choice) { setChoice(value); setVerified(false); setError(""); }
  return <section class="job-review-check">
    <h3>Resolve this attempt</h3>
    {recoveryDecision && <p>A previous decision was interrupted. Confirm it again to finish recording it.</p>}
    {error && <p role="alert">{error}</p>}
    {!choice ? <>
      <button type="button" class="btn" onClick={() => select("committed")}>Record completion</button>
      <button type="button" class="btn" onClick={() => select("retry")}>Allow a later retry</button>
    </> : <>
      <p>{choice === "committed"
        ? "Record the verified completion and prevent this attempt from running again. This does not approve proposed changes."
        : "Permit another attempt only if nothing happened. This sends nothing now. The scheduler may act when the job is next due and enabled, or an operator may run it manually."}</p>
      <label><input type="checkbox" checked={verified} onChange={event => setVerified(event.currentTarget.checked)} />
        {choice === "committed" ? "I verified the work completed, including any external comment." : "I verified externally that no effect occurred."}</label>
      <button type="button" class="btn" disabled={!verified || busy} onClick={() => void confirm()}>Confirm decision</button>
    </>}
    {choice && !recoveryDecision && <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => setChoice(undefined)}>Leave pending</button>}
    {!choice && <p>Leave this review open if the result is partial or uncertain.</p>}
  </section>;
}

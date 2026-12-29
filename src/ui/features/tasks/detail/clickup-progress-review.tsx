import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";

type Review = { attempt: string; taskId: string; connectionId: string; workspace: string; listId: string;
  listName: string; target: string; targetName: string; targetUrl: string; milestones: string[];
  milestoneOptions: string[]; mentions: string[]; comment: string };

export function ClickUpProgressReview({ taskId }: { taskId: string }) {
  const [review, setReview] = useState<Review>();
  const [text, setText] = useState("");
  const [milestones, setMilestones] = useState<string[]>([]);
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ attempt: string; connectionId: string }>();
  const [candidate, setCandidate] = useState<{ commentId: string; url: string }>();
  const [verifiedUrl, setVerifiedUrl] = useState("");
  const [showRepeat, setShowRepeat] = useState(false);
  const [repeatAcknowledged, setRepeatAcknowledged] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api<{ attempt: string; connectionId: string; state: "pending" | "verified"; url?: string }>(`/api/clickup/reviewed-comment/pending/${encodeURIComponent(taskId)}`)
      .then(value => {
        if (!active || !value) return;
        if (value.state === "verified" && value.url) { setVerifiedUrl(value.url); }
        else setPending({ attempt: value.attempt, connectionId: value.connectionId });
      }).catch(() => undefined);
    return () => { active = false; };
  }, [taskId]);
  async function prepare() {
    setBusy(true); setError("");
    try { const next = await api<Review>("/api/clickup/reviewed-comment/preview", { method: "POST", body: JSON.stringify({ taskId }) });
      if (!next) throw Error();
      setReview(next); setText(next.comment); setMilestones(next.milestones); setAuthorized(false); setRepeatAcknowledged(false); setShowRepeat(false); }
    catch { setError("Could not prepare a ClickUp progress comment."); }
    finally { setBusy(false); }
  }
  async function submit() {
    if (!review) return;
    if (!authorized) { setError("Authorize this ClickUp comment before posting."); return; }
    if (showRepeat && !repeatAcknowledged) { setError("Acknowledge the repeated ClickUp update before posting."); return; }
    setBusy(true); setError("");
    try { const result = await api<{ state: "verified" | "pending" | "repeat"; url?: string }>("/api/clickup/reviewed-comment/submit", {
      method: "POST", body: JSON.stringify({ ...review, text, authorize: authorized, confirm: true, repeatAcknowledged }) });
      if (result?.state === "repeat") { setShowRepeat(true); setError("This comment has already been posted."); return; }
      if (result?.state === "verified" && result.url) { setVerifiedUrl(result.url); setReview(undefined); }
      else { setPending({ attempt: review.attempt, connectionId: review.connectionId }); setReview(undefined); }
    } catch {
      const uncertain = await api<{ attempt: string; connectionId: string; state: "pending" | "verified"; url?: string }>(
        `/api/clickup/reviewed-comment/pending/${encodeURIComponent(taskId)}`).catch(() => null);
      if (uncertain?.attempt === review.attempt && uncertain.state === "verified" && uncertain.url) { setVerifiedUrl(uncertain.url); setReview(undefined); }
      else if (uncertain?.state === "pending") { setPending({ attempt: uncertain.attempt, connectionId: uncertain.connectionId }); setReview(undefined); }
      else setError("Could not post the reviewed comment. Review the current ClickUp link and try again.");
    }
    finally { setBusy(false); }
  }
  async function reconcile(confirmCommentId?: string) {
    if (!pending) return;
    setBusy(true);
    setError(""); setCandidate(undefined);
    try { const result = await api<{ state: "verified" | "pending" | "candidate"; url?: string; commentId?: string }>("/api/clickup/reviewed-comment/reconcile", {
      method: "POST", body: JSON.stringify({ ...pending, confirmCommentId }) });
      if (result?.state === "candidate" && result.url && result.commentId) {
        setCandidate({ commentId: result.commentId, url: result.url });
      } else if (result?.state === "pending") setError("No matching comment confirmed yet. Check again later.");
      if (result?.state === "verified" && result.url) { setPending(undefined); setVerifiedUrl(result.url); }
    } catch { setError("Could not reconcile the ClickUp comment."); }
    finally { setBusy(false); }
  }
  function closeReview() {
    const active = review;
    setReview(undefined);
    if (active) void api(`/api/clickup/reviewed-comment/preview/${encodeURIComponent(active.attempt)}`, {
      method: "DELETE", body: JSON.stringify({ connectionId: active.connectionId }) }).catch(() => undefined);
  }
  function chooseMilestone(value: string, checked: boolean) {
    const next = checked ? [...milestones, value] : milestones.filter(item => item !== value);
    setMilestones(next); setShowRepeat(false); setRepeatAcknowledged(false); setError("");
    if (review) setText(`${review.targetName}${next.length ? `\n\n${next.map(item => `• ${item}`).join("\n")}` : ""}`);
  }
  return <div class="clickup-progress-review">
    <button class="btn btn-sm" type="button" disabled={busy || !!pending} onClick={() => void prepare()}>Review progress comment</button>
    {pending && <button class="btn btn-sm" type="button" disabled={busy} onClick={() => void reconcile()}>Reconcile pending comment</button>}
    {candidate && <div role="status">
      <a href={candidate.url} target="_blank" rel="noopener noreferrer">Check possible match in ClickUp</a>
      <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void reconcile(candidate.commentId)}>
        Confirm this is the posted comment
      </button>
    </div>}
    {verifiedUrl && <a class="btn btn-sm" href={verifiedUrl} target="_blank" rel="noopener noreferrer">Open ClickUp comment</a>}
    {error && <span role="alert">{error}</span>}
    <EditDialog open={!!review} title="Review ClickUp progress comment" description="Confirm the linked destination and exact comment before posting."
      primaryLabel="Post comment" busy={busy} dirty={!!review} error={error} onClose={closeReview} onSubmit={() => void submit()}>
      {review && <div class="edit-dialog-fields">
        <p><strong>Workspace</strong> {review.workspace}</p><p><strong>List</strong> {review.listName}</p>
        <p><strong>Task</strong> <a href={`https://app.clickup.com/t/${encodeURIComponent(review.target)}`} target="_blank" rel="noopener noreferrer">{review.targetName}</a></p>
        <fieldset><legend>Source milestones</legend>{review.milestoneOptions.length ? review.milestoneOptions.map(value => <label class="edit-row" key={value}>
          <input type="checkbox" checked={milestones.includes(value)} onChange={event => chooseMilestone(value, (event.currentTarget as HTMLInputElement).checked)} /> {value}
        </label>) : <span class="edit-row-hint">No recorded milestones are available.</span>}</fieldset>
        <p><strong>Mentions</strong> {review.mentions.length ? review.mentions.join(", ") : "None"}</p>
        <label class="edit-field"><span class="edit-row-label">Comment</span><textarea value={text} onInput={event => { setText((event.currentTarget as HTMLTextAreaElement).value); setShowRepeat(false); setRepeatAcknowledged(false); setError(""); }} rows={8} /></label>
        <label class="edit-row"><input type="checkbox" checked={authorized} onChange={event => setAuthorized((event.currentTarget as HTMLInputElement).checked)} /> Authorize this ClickUp comment write</label>
        {showRepeat && <label class="edit-row"><input type="checkbox" checked={repeatAcknowledged} onChange={event => setRepeatAcknowledged((event.currentTarget as HTMLInputElement).checked)} /> I acknowledge this update was already posted and want to repeat it</label>}
      </div>}
    </EditDialog>
  </div>;
}

import { useState } from "preact/hooks";
import type { Correction, CorrectionPreview, KnowledgeControl, KnowledgeMode, KnowledgePreview, KnowledgeSettings as Settings } from "../../../../shared/assistant-knowledge.ts";

export function KnowledgeSettings({ settings, control }: { settings: Settings; control: KnowledgeControl }) {
  const [preview, show] = useState<KnowledgePreview | null>(null);
  const [correction, showCorrection] = useState<CorrectionPreview | null>(null);
  const [draft, setDraft] = useState<Correction>({ projectId: "", id: "", revision: 1, body: "", reason: "" });
  const [flag, setFlag] = useState({ projectId: "", source: "", reason: "" });
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  async function run(command: Parameters<KnowledgeControl>[0]) {
    if (busy) return;
    wait(true); fail(false);
    try {
      const result = await control(command);
      show(command.action === "preview" && result && "fields" in result ? result : null);
      showCorrection(command.action === "correction-preview" && result && "previous" in result ? result : null);
    } catch { fail(true); show(null); showCorrection(null); }
    finally { wait(false); }
  }
  const projects = settings.projects.filter(p => p.write);
  return <section aria-label="Project knowledge access">
    <h2>Project knowledge</h2>
    <p>Model destination: {settings.destination}</p>
    <ul>{settings.projects.map(p => <li key={p.ref}>
      <span>{p.name} ({p.ref})</span>{" "}
      {(["read", "write"] as KnowledgeMode[]).map(mode => <button key={mode} disabled={busy || (mode === "write" && !p.read)}
        onClick={() => void run({ action: p[mode] ? "revoke" : "preview", projectId: p.ref, mode })}>
        {p[mode] ? "Revoke" : "Review"} {mode} access
      </button>)}
    </li>)}</ul>
    {preview && <section aria-label="Review knowledge access">
      <h3>{preview.name} ({preview.projectId})</h3><p>Access level: {preview.mode}</p><p>Model destination: {preview.destination}</p>
      <ul>{preview.fields.map(field => <li key={field}>{field}</li>)}</ul>
      <button disabled={busy} onClick={() => void run({ action: "confirm", ref: preview.ref })}>Grant access</button>
      <button disabled={busy} onClick={() => show(null)}>Cancel</button>
    </section>}
    {!!projects.length && !correction && <section aria-label="Correct a project note">
      <fieldset disabled={busy}>
      <h3>Correct a project note</h3>
      <label>Project<select value={draft.projectId} onChange={e => setDraft({ ...draft, projectId: e.currentTarget.value })}>
        <option value="">Select a project</option>
        {projects.map(p => <option value={p.ref} key={p.ref}>{p.name} ({p.ref})</option>)}
      </select></label>
      <label>Note ID<input value={draft.id} onInput={e => setDraft({ ...draft, id: e.currentTarget.value })} /></label>
      <label>Revision<input type="number" min="1" value={draft.revision} onInput={e => setDraft({ ...draft, revision: Number(e.currentTarget.value) })} /></label>
      <label>Corrected text<textarea value={draft.body} onInput={e => setDraft({ ...draft, body: e.currentTarget.value })} /></label>
      <label>Reason<textarea value={draft.reason} onInput={e => setDraft({ ...draft, reason: e.currentTarget.value })} /></label>
      <button disabled={busy || !draft.projectId || !draft.id || !draft.body.trim() || !draft.reason.trim()}
        onClick={() => void run({ action: "correction-preview", correction: draft })}>Review correction</button>
      </fieldset>
    </section>}
    {settings.projects.some(p => p.read) && <section aria-label="Flag a discrepancy privately">
      <h3>Flag a discrepancy privately</h3>
      <label>Project<select value={flag.projectId} onChange={e => setFlag({ ...flag, projectId: e.currentTarget.value })}>
        <option value="">Select a project</option>
        {settings.projects.filter(p => p.read).map(p => <option value={p.ref} key={p.ref}>{p.name} ({p.ref})</option>)}
      </select></label>
      <label>Source ID<input value={flag.source} onInput={e => setFlag({ ...flag, source: e.currentTarget.value })} /></label>
      <label>Discrepancy<textarea value={flag.reason} onInput={e => setFlag({ ...flag, reason: e.currentTarget.value })} /></label>
      <button disabled={busy || !flag.projectId || !flag.source.trim() || !flag.reason.trim()}
        onClick={() => void run({ action: "flag", ...flag }).then(() => setFlag({ projectId: "", source: "", reason: "" }))}>Save private flag</button>
    </section>}
    {correction && <section aria-label="Review correction">
      <h3>{correction.title}</h3><p>Project {draft.projectId}</p><p>Previous text</p><pre>{correction.previous}</pre>
      <p>Corrected text</p><pre>{correction.body}</pre><p>{correction.reason}</p>
      <button disabled={busy} onClick={() => void run({ action: "correction-confirm", ref: correction.ref })}>Confirm correction</button>
      <button disabled={busy} onClick={() => showCorrection(null)}>Cancel</button>
    </section>}
    {error && <p role="alert">Couldn’t update project knowledge. Refresh and try again.</p>}
  </section>;
}

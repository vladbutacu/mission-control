import { useEffect, useState } from "preact/hooks";
import type { TicketAssociation, TicketControl, TicketDraft, TicketFollowup, TicketFollowupOptions, TicketLink, TicketPreview, TicketRecovery, TicketSettings } from "../../../../shared/assistant-tickets.ts";

export function TicketPanel({ control, chatId, inboxRef, excerpt, close }: {
  control: TicketControl; chatId?: string | undefined; inboxRef?: string | undefined; excerpt?: string | undefined; close: () => void;
}) {
  const [settings, setSettings] = useState<TicketSettings>();
  const [links, setLinks] = useState<TicketLink[]>([]);
  const [associations, setAssociations] = useState<TicketAssociation[]>([]);
  const [followups, setFollowups] = useState<Record<string, TicketFollowup>>({});
  const [followupOptions, setFollowupOptions] = useState<Record<string, TicketFollowupOptions>>({});
  const [selections, setSelections] = useState<Record<string, { environment: string; milestone: TicketFollowup["selection"]["milestone"] }>>({});
  const [recoveries, setRecoveries] = useState<TicketRecovery[]>([]);
  const [grant, setGrant] = useState<{ ref: string; name: string }>();
  const [preview, setPreview] = useState<TicketPreview>();
  const [result, setResult] = useState<TicketLink>();
  const [projectId, project] = useState("");
  const [workflowId, workflow] = useState("");
  const [title, setTitle] = useState("");
  const [request, setRequest] = useState(excerpt ?? "");
  const [criteria, setCriteria] = useState("");
  const [retain, setRetain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    setSettings(await control({ action: "settings" }) as TicketSettings);
    setLinks(await control({ action: "links" }) as TicketLink[]);
    if (inboxRef || chatId) {
      const current = await control({ action: "origin-associations", ...(inboxRef ? { inboxRef } : chatId ? { chatId } : {}) }) as TicketAssociation[];
      setAssociations(current);
      const options = await Promise.all(current.map(async association => [association.ref,
        await control({ action: "followup-options", ref: association.ref }) as TicketFollowupOptions] as const));
      const mapped = Object.fromEntries(options);
      setFollowupOptions(mapped);
      setSelections(Object.fromEntries(options.map(([ref, value]) => [ref, {
        environment: value.selection?.environment ?? value.environments[0] ?? "",
        milestone: value.selection?.milestone ?? "merged",
      }])));
    }
    setRecoveries(await control({ action: "recoveries" }) as TicketRecovery[]);
  }
  useEffect(() => { void load().catch(() => setError("Couldn’t load ticket settings.")); }, []);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch { setError("The request could not be completed. Refresh and review the current state."); }
    finally { setBusy(false); }
  }
  function draft(existingId?: string): TicketDraft {
    return { projectId, workflowId, title, request, criteria: criteria.split("\n").map(v => v.trim()).filter(Boolean),
      ...(existingId && { existingId }) };
  }
  async function review(existingId?: string) {
    await run(async () => {
      const next = await control({ action: "preview", draft: draft(existingId) }) as TicketPreview;
      if (!next?.ref) throw Error("Missing preview");
      setPreview(next);
      setRetain(false);
    });
  }
  async function confirm(ref: string, recovery = false) {
    await run(async () => {
      const value = await control({ action: "confirm", ref, retain: recovery ? false : retain,
        ...(!recovery && retain && inboxRef && { inboxRef }),
        ...(!recovery && retain && !inboxRef && chatId && { chatId }) }) as TicketLink;
      if (!value?.id) throw Error("Missing ticket");
      setResult(value);
      setPreview(undefined);
      await load();
    });
  }
  return <section aria-label="Project ticket handoff" class="content personal-inbox">
    <h2>Project ticket</h2>
    <button type="button" onClick={close}>Close</button>
    {error && <p role="alert">{error}</p>}
    {result && <p role="status">Ticket <a href={result.url} target="_blank" rel="noopener noreferrer">{result.title}</a></p>}
    {!preview && associations.map(association => <section key={association.ref} aria-label={`Customer follow-up for ${association.link.title}`}>
      {(() => {
      const selected = selections[association.ref] ?? { environment: "", milestone: "merged" as const };
      const draft = followups[association.ref];
      return <>
      <h3>Customer follow-up</h3>
      <p>Linked ticket · <a href={association.link.url} target="_blank" rel="noopener noreferrer">{association.link.title}</a></p>
      <label>Environment
        <select value={selected.environment} onChange={e => {
          setSelections({ ...selections, [association.ref]: { ...selected, environment: e.currentTarget.value } });
          const next = { ...followups }; delete next[association.ref]; setFollowups(next);
        }}>
          <option value="">Choose after loading evidence</option>
          {followupOptions[association.ref]?.environments.map(value => <option key={value} value={value}>
            {value === "unverified" ? "No verified environment" : value}
          </option>)}
        </select>
      </label>
      <label>Milestone
        <select value={selected.milestone} onChange={e => {
          setSelections({ ...selections, [association.ref]: { ...selected, milestone: e.currentTarget.value as TicketFollowup["selection"]["milestone"] } });
          const next = { ...followups }; delete next[association.ref]; setFollowups(next);
        }}>
          <option value="merged">Merged</option><option value="deployed">Deployed</option><option value="validated">Validated</option>
        </select>
      </label>
      <button type="button" disabled={busy || !selected.environment} onClick={() => void run(async () => {
        const next = await control({ action: "followup", ref: association.ref, ...selected }) as TicketFollowup;
        setFollowups({ ...followups, [association.ref]: next });
      })}>Prepare update</button>
      {draft && <>
        <h4>Supporting delivery events</h4>
        {draft.supportingEvents.length ? <ul>{draft.supportingEvents.map((event, i) => <li key={i}>{event}</li>)}</ul> : <p>No verified delivery events for this milestone.</p>}
        <label>Proposed response<textarea value={draft.body} maxLength={8192} onInput={e => setFollowups({ ...followups, [association.ref]: { ...draft, body: e.currentTarget.value } })} /></label>
        <p>{draft.qualified ? "This update is qualified because the selected milestone is not verified." : "The selected milestone is supported by delivery evidence."}</p>
        {inboxRef && <button type="button" disabled={busy} onClick={() => void run(async () => {
          await control({ action: "reply-preview", ref: association.ref, environment: draft.selection.environment,
            milestone: draft.selection.milestone, fingerprint: draft.fingerprint, body: draft.body });
          close();
        })}>Review reply in Gmail</button>}
      </>}
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        await control({ action: "unlink", ref: association.ref });
        const next = { ...followups }; delete next[association.ref]; setFollowups(next); await load();
      })}>Unlink conversation</button>
      </>;
      })()}
    </section>)}
    {settings && <>
      {!preview && <details>
        <summary>Creation access</summary>
        <ul>{settings.projects.map(p => <li key={p.id}>{p.name}{" "}
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            if (p.granted) {
              await control({ action: "revoke", projectId: p.id });
              if (projectId === p.id) project("");
              await load();
            } else setGrant(await control({ action: "grant-preview", projectId: p.id }) as { ref: string; name: string });
          })}>{p.granted ? "Revoke creation access" : "Review creation access"}</button>
        </li>)}</ul>
        {grant && <div>
          <p>Allow ticket creation in {grant.name} after reviewing each ticket.</p>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await control({ action: "grant", ref: grant.ref }); setGrant(undefined); await load();
          })}>Grant creation access</button>{" "}
          <button type="button" onClick={() => setGrant(undefined)}>Cancel</button>
        </div>}
      </details>}
      {preview ? <div>
        <h3>Review ticket</h3>
        <p>Project · {preview.project}</p><p>Workflow · {preview.workflow}</p>
        <p><strong>{preview.draft.title}</strong></p><pre>{preview.draft.request}</pre>
        <h4>Acceptance criteria</h4>
        <ul>{preview.draft.criteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
        {preview.draft.existingId && <p>Use existing ticket · {preview.matches.find(m => m.id === preview.draft.existingId)?.name ?? preview.draft.existingId}</p>}
        <label><input type="checkbox" checked={retain} onChange={e => setRetain(e.currentTarget.checked)} />
          {" "}Keep a private link to this {inboxRef ? "Inbox item" : "chat"}</label>
        <div class="buttons">
          <button type="button" disabled={busy} onClick={() => void confirm(preview.ref)}>
            {preview.draft.existingId ? "Link existing ticket" : "Create ticket"}</button>
          <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>Edit</button>
          <button type="button" disabled={busy} onClick={() => { setPreview(undefined); close(); }}>Cancel</button>
        </div>
        {!preview.draft.existingId && !!preview.matches.length && <div>
          <h4>Possible matches</h4>
          {preview.matches.map(m => <button key={m.id} type="button" disabled={busy} onClick={() => void review(m.id)}>Review link to {m.name}</button>)}
        </div>}
      </div> : <form onSubmit={e => { e.preventDefault(); void review(); }}>
        <label>Project
          <select required value={projectId} onChange={e => project(e.currentTarget.value)}>
            <option value="">Choose a project</option>
            {settings.projects.filter(p => p.granted).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Workflow
          <select required value={workflowId} onChange={e => workflow(e.currentTarget.value)}>
            <option value="">Choose a workflow</option>
            {settings.workflows.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
        <label>Title<input type="text" required maxLength={160} value={title} onInput={e => setTitle(e.currentTarget.value)} /></label>
        <label>Request to share<textarea required maxLength={4000} value={request} onInput={e => setRequest(e.currentTarget.value)} /></label>
        <label>Acceptance criteria, one per line<textarea required maxLength={10000} value={criteria} onInput={e => setCriteria(e.currentTarget.value)} /></label>
        <button type="submit" disabled={busy}>Review ticket</button>
      </form>}
      {!preview && !!recoveries.length && <div><h3>Pending confirmations</h3>
        {recoveries.map(r => <div key={r.ref}><p>{r.draft.title}</p>
          <button type="button" disabled={busy} onClick={() => void confirm(r.ref, true)}>Recover ticket</button></div>)}
      </div>}
      {!preview && !!links.length && <div><h3>Recent tickets</h3>
        {links.map((link, i) => <p key={i}><a href={link.url} target="_blank" rel="noopener noreferrer">{link.title}</a></p>)}
      </div>}
    </>}
  </section>;
}

export function TicketOriginLinks({ control, chatId, inboxRef }: {
  control: TicketControl; chatId?: string | undefined; inboxRef?: string | undefined;
}) {
  const [links, setLinks] = useState<TicketLink[]>([]);
  useEffect(() => {
    let active = true;
    if (chatId || inboxRef) void control({ action: "origin-links", ...(chatId && { chatId }), ...(inboxRef && { inboxRef }) })
      .then(result => { if (active && Array.isArray(result)) setLinks(result as TicketLink[]); }).catch(() => {});
    return () => { active = false; };
  }, [control, chatId, inboxRef]);
  return links.length ? <div aria-label="Linked project tickets">{links.map(link =>
    <p key={link.id}><a href={link.url} target="_blank" rel="noopener noreferrer">{link.title}</a></p>)}</div> : null;
}

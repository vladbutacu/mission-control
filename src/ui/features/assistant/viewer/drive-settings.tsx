import { useEffect, useRef, useState } from "preact/hooks";
import type { DriveInput, DriveSettings } from "../../../../shared/assistant-drive.ts";
import "./drive-settings.css";

type Props = { settings: DriveSettings; command: (input: DriveInput) => Promise<{ settings?: DriveSettings; error?: string }> };
type Command = DriveInput extends infer T ? T extends { revision: number } ? Omit<T, "revision"> : never : never;

export function DriveSettingsPanel({ settings, command }: Props) {
  const [current, setCurrent] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [shareFor, setShareFor] = useState("");
  const [project, setProject] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const poll = useRef<AbortController | null>(null);
  useEffect(() => { setCurrent(settings); }, [settings]);
  useEffect(() => {
    const id = current.attempt?.id;
    if (!id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await command({ action: "pending", revision: current.revision, id });
        if (!active) return;
        if (result.settings) setCurrent(result.settings);
        if (result.error) setError(result.error);
        if (result.settings?.attempt) timer = setTimeout(() => void check(), 1000);
      } catch { if (active) setError("Google sign-in status could not be checked."); }
    };
    timer = setTimeout(() => void check(), 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [current.attempt?.id, current.revision, command]);
  useEffect(() => {
    if (!current.connected) return;
    const timer = setInterval(() => {
      void command({ action: "refresh", revision: current.revision }).then(result => {
        if (result.settings) setCurrent(result.settings);
        if (result.error) setError(result.error);
      }).catch(() => setError("Google Drive access could not be refreshed."));
    }, 60_000);
    return () => clearInterval(timer);
  }, [current.connected, current.revision, command]);
  useEffect(() => () => poll.current?.abort(), []);
  async function act(input: Command) {
    setBusy(true);
    setError("");
    try {
      const result = await command({ ...input, revision: current.revision } as DriveInput);
      if (result.settings) setCurrent(result.settings);
      if (result.error) setError(result.error);
    } catch { setError("Could not update Google Drive access."); }
    finally { setBusy(false); }
  }
  async function openPicker() {
    if (!current.picker) return;
    const ref = current.picker;
    window.open(ref.url, "mc-drive-picker", "popup,width=800,height=700");
    poll.current?.abort();
    const controller = new AbortController();
    poll.current = controller;
    for (let attempt = 0; attempt < 120; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (controller.signal.aborted) return;
      try {
        const result = await command({ action: "selection", revision: current.revision, nonce: ref.nonce });
        if (result.settings?.pendingDocuments?.length) {
          setCurrent(result.settings);
          setPicked(result.settings.pendingDocuments.filter(row => row.state === "current").map(row => row.id));
          return;
        }
      } catch { if (!controller.signal.aborted) setError("The document picker expired. Open it again."); return; }
    }
    if (!controller.signal.aborted) setError("The document picker expired. Open it again.");
  }
  return <section class="source-manager drive-settings" aria-label="Google Drive documents">
    <h3>Google Drive</h3>
    {current.connected ? <>
      {current.email && <p>Connected as <bdi>{current.email}</bdi></p>}
      <p>Only selected documents are available to Sam. Google grants file-level create and edit access to files selected through Picker. Mission Control only reads documents.</p>
      <button disabled={busy} onClick={() => void act({ action: "picker" })}>Choose documents</button>
      <button disabled={busy} onClick={() => void act({ action: "disconnect" })}>Disconnect</button>
      {current.picker && <button disabled={busy} onClick={() => void openPicker()}>Open document picker</button>}
      {current.pendingDocuments && <div class="drive-selection-review">
        <h4>Review selected documents</h4>
        <p>Account · <bdi>{current.email}</bdi></p>
        <p>Destination · {current.destination}</p>
        <p>Visibility · Private to you and Sam until shared with a project</p>
        <ul>{current.pendingDocuments.map(document => <li key={document.id}>
          {document.state === "current" && <label><input type="checkbox" checked={picked.includes(document.id)} onChange={event => {
            const checked = (event.currentTarget as HTMLInputElement).checked;
            setPicked(ids => checked ? [...ids, document.id] : ids.filter(id => id !== document.id));
          }} /> Include</label>}
          <a href={document.webViewLink} target="_blank" rel="noopener noreferrer">{document.title}</a>
          <small>File ID · <code>{document.id}</code></small>
          <small>{document.state} · {document.revisionId ?? document.modifiedTime}</small>
        </li>)}</ul>
        <button disabled={busy || !picked.length} onClick={() => void act({ action: "include", ids: picked })}>Include selected documents</button>
      </div>}
      <ul>
        {current.documents.map(document => <li key={document.id}>
          <a href={document.webViewLink} target="_blank" rel="noopener noreferrer">{document.title}</a>
          <small>File ID · <code>{document.id}</code></small>
          <small>{document.state} · {document.revisionId ?? document.modifiedTime}</small>
          {document.sharedProject && <small>Shared with {document.sharedProject}</small>}
          {document.state === "current" && <button disabled={busy} onClick={() => { setShareFor(document.id); setExcerpt(""); }}>Share reviewed excerpt</button>}
          {shareFor === document.id && <div class="drive-share-review">
            <p>Preview the exact excerpt and project destination before sharing.</p>
            <label>Project <select value={project} onChange={event => setProject((event.currentTarget as HTMLSelectElement).value)}>
              <option value="">Choose a project</option>{current.projects?.map(item => <option value={item.ref}>{item.name}</option>)}
            </select></label>
            <p>Destination · {current.projects?.find(item => item.ref === project)?.name ?? "Choose a project"}</p>
            <label>Excerpt <textarea value={excerpt} maxLength={2000} onInput={event => setExcerpt((event.currentTarget as HTMLTextAreaElement).value)} /></label>
            <p>Preview · {excerpt || "No excerpt selected"}</p>
            <button disabled={busy || !project || !excerpt.trim()} onClick={() => {
              void act({ action: "share", id: document.id, project, excerpt }).then(() => setShareFor(""));
            }}>Share excerpt</button>
            {document.sharedProject && <button disabled={busy} onClick={() => void act({ action: "unshare", id: document.id })}>Stop sharing</button>}
          </div>}
          <button disabled={busy} onClick={() => void act({ action: "remove", id: document.id })}>Remove</button>
        </li>)}
      </ul>
    </> : <>
      <p>Connect a separate Google Drive authorization. Gmail access does not grant Drive access. Google grants file-level create and edit access to documents selected through Picker. Mission Control only reads documents.</p>
      <button disabled={busy} onClick={() => void act({ action: "connect" })}>Connect Google Drive</button>
      {current.attempt && <>
        <a href={current.attempt.url} target="_blank" rel="noopener noreferrer">Continue Google sign-in</a>
        <button disabled={busy} onClick={() => void act({ action: "cancel", id: current.attempt!.id })}>Cancel sign-in</button>
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

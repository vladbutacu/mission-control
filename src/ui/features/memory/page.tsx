import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { icon } from "@ui/shell/icons.js";
import { ui, relativeTime } from "@ui/app/state.js";
import { confirm } from "@ui/overlays/confirm.js";
import { toast } from "@ui/overlays/toast.js";
import type { MemoryPage } from "@ui/app/types.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { isMemoryPage, noteUrl, sameNote, type Note } from "./match.js";
import { CaptureNote } from "./note-dialog.js";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(name, 16) }} />;
}

const evidenceTypes = new Map([
  ["task", "Task"], ["proposal", "Proposal"], ["run", "Run"], ["run-artifact", "Run artifact"]
]);

function summary(page: MemoryPage) {
  const type = evidenceTypes.get(page.sourceType ?? "") ?? page.type ?? "Note";
  const text = page.snippet ?? page.content?.slice(0, 200) ?? "";
  const excerpt = page.tags?.includes("auto")
    ? text.split("_Auto-captured ")[0]!.replace(/^## Context\s+/, "").replace(/^## /, "").replaceAll("**", "")
    : text;
  return (
    <>
      <strong>{page.title}</strong>
      <span>{excerpt}</span>
      <small>{[
        type.charAt(0).toUpperCase() + type.slice(1), page.updatedAt && relativeTime(page.updatedAt)
      ].filter(Boolean).join(" · ")}</small>
    </>
  );
}

export function MemoryPanel({ projectId }: { projectId: string }) {
  return <ProjectMemory key={projectId} projectId={projectId} />;
}

function ProjectMemory({ projectId }: { projectId: string }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MemoryPage[] | null>(null);
  const [pending, setPending] = useState("");
  const [preview, setPreview] = useState<Note | null>(null);
  const [capture, setCapture] = useState(false);
  const [removed, setRemoved] = useState(new Map<string, number>());
  const field = useRef<HTMLInputElement>(null);
  const request = useRef(0);

  const notes = (ui.data?.memoryPages ?? []).filter(isMemoryPage)
    .filter(note => note.projectId === projectId && removed.get(note.id) !== note.revision);
  const current = new Map(notes.map(note => [note.id, note]));
  const versions = JSON.stringify(notes.map(({ id, revision, slug }) => [id, revision, slug]));

  function reset(value = "") {
    request.current++;
    setPending("");
    setResults(null);
    setPreview(null);
    setQuery(value);
  }

  useLayoutEffect(() => {
    reset(query);
    return () => { request.current++; };
  }, [versions]);

  async function perform(label: string, operation: () => Promise<() => void>) {
    const active = ++request.current;
    setPending(label);
    try {
      const apply = await operation();
      if (active === request.current) apply();
    } catch (error) {
      if (active === request.current) {
        toast(error instanceof Error ? error.message : "Could not load project memory.", { tone: "error" });
      }
    } finally {
      if (active === request.current) setPending("");
    }
  }

  function search() {
    if (!query.trim()) return reset();
    setResults(null);
    void perform("Searching…", async () => {
      const params = new URLSearchParams({ projectId, q: query.trim() });
      const hits = await api<MemoryPage[]>(`/api/memory/index/search?${params}`);
      return () => setResults((hits ?? []).filter(hit => hit.projectId === projectId &&
        (evidenceTypes.has(hit.sourceType ?? "") || sameNote(hit, current.get(hit.id)))));
    });
  }

  function rebuild() {
    void perform("Rebuilding index…", async () => {
      await api("/api/memory/index/rebuild", { method: "POST", body: JSON.stringify({ projectId }) });
      return () => {
        reset();
        toast("Search index rebuilt.", { tone: "success" });
        document.dispatchEvent(new CustomEvent("harness:refresh"));
      };
    });
  }

  function open(note: Note) {
    void perform("Opening note…", async () => {
      const loaded = await api<MemoryPage>(noteUrl(note));
      if (!loaded || !sameNote(loaded, note)) throw new Error("This note changed. Refresh and try again.");
      return () => setPreview(loaded);
    });
  }

  async function remove(note: Note) {
    const active = ++request.current;
    setPending("");
    const ok = await confirm({
      title: "Remove memory?",
      message: `Remove “${note.title}” (${note.slug})? This is irreversible.`,
      confirmLabel: "Remove",
      tone: "danger"
    });
    if (!ok || active !== request.current) return;
    try {
      await api(noteUrl(note), { method: "DELETE" });
      setRemoved(prev => new Map(prev).set(note.id, note.revision));
      if (active === request.current) reset();
      toast("Memory removed.", { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to remove memory.", { tone: "error" });
    }
  }

  const pages = results ?? notes;
  return (
    <section class="project-panel project-panel-memory">
      <div class="project-section-head">
        <h2>Notes</h2>
        <div class="memory-actions">
          <button class="btn btn-ghost btn-icon" type="button" aria-label="Rebuild index" title="Rebuild index"
            disabled={pending === "Rebuilding index…"} onClick={rebuild}>
            <Icon name="refresh" />
          </button>
          <button class="btn btn-primary" type="button" onClick={() => {
            request.current++;
            setPending("");
            setCapture(true);
          }}>
            <Icon name="plus" /> Capture
          </button>
        </div>
      </div>
      <div class="memory-search" role="search">
        <input ref={field} class="input" id="memSearch" placeholder="Search project"
          aria-label="Search notes and project activity" value={query}
          onInput={e => reset(e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.isComposing) {
              e.preventDefault();
              search();
            }
            if (e.key === "Escape") reset();
          }} />
        {query && (
          <button class="btn btn-ghost btn-icon" type="button" aria-label="Clear search" title="Clear search"
            onClick={() => { reset(); field.current?.focus(); }}>
            <Icon name="x" />
          </button>
        )}
        <button class="btn btn-icon" type="button" aria-label="Search" title="Search" onClick={search}>
          <Icon name="search" />
        </button>
      </div>
      <div role="status" class="muted">{pending || (!pages.length
        ? results ? "No matches in this project." : "No notes yet."
        : results ? `${pages.length} ${pages.length === 1 ? "match" : "matches"}` : "")}</div>
      <div>
        {pages.map(page => (
          <div class="memory-row" key={JSON.stringify([page.sourceType, page.id])}>
            {isMemoryPage(page) ? (
              <>
                <button class="memory-summary" type="button" data-open-page={page.slug}
                  aria-label={`Open ${page.title}`} onClick={() => open(page)}>
                  {summary(page)}
                </button>
                <button class="btn btn-icon btn-ghost" type="button" aria-label={`Remove memory ${page.title}`}
                  title="Remove memory" onClick={() => void remove(page)}>
                  <Icon name="trash" />
                </button>
              </>
            ) : <div class="memory-summary">{summary(page)}</div>}
          </div>
        ))}
      </div>
      {capture && <CaptureNote projectId={projectId} onSaved={() => reset()} onClose={() => setCapture(false)} />}
      {preview && sameNote(preview, current.get(preview.id)) && (
        <EditDialog open readOnly title={preview.title} onClose={() => setPreview(null)}>
          <div class="memory-note">
            <span class="muted">{[preview.type, ...(preview.tags ?? []).filter(tag =>
              tag !== preview.type && tag !== "auto")].filter(Boolean).join(" · ")}</span>
            <div class="message-body">{preview.content}</div>
          </div>
        </EditDialog>
      )}
    </section>
  );
}

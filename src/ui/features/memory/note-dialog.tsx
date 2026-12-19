import { render } from "preact";
import { useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";

export function openCaptureMemory(projectId?: string): void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  function close() {
    render(null, host);
    host.remove();
  }
  render(<CaptureNote projectId={projectId ?? ""} onClose={close} />, host);
}

export function CaptureNote({ projectId, onClose, onSaved }: { projectId: string; onClose: () => void; onSaved?: () => void }) {
  const projects = ui.data?.projects ?? [];
  const [draft, setDraft] = useState({ projectId, title: "", content: "", slug: "", type: "note", tags: "" });
  const [fallback] = useState(() => "note-" + crypto.randomUUID().slice(0, 8));
  const suggested = draft.title.normalize("NFKD").replace(/\p{Mark}+/gu, "").toLowerCase()
    .match(/[a-z0-9]+/g)?.join("-") || fallback;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const project = projects.find(p => p.id === draft.projectId);
  const [dirty, setDirty] = useState(false);

  function input(name: keyof typeof draft) {
    return {
      id: `memory-${name}`, name, value: draft[name], disabled: busy,
      onInput: (event: Event) => {
        setDraft({ ...draft, [name]: (event.currentTarget as HTMLInputElement).value });
        setDirty(true);
        setError("");
      }
    };
  }

  async function save() {
    if (!project || busy) return;
    setBusy(true);
    try {
      await api("/api/memory/pages", {
        method: "POST",
        body: JSON.stringify({ ...draft, slug: draft.slug.trim() || suggested, tags: draft.tags.split(",").map(tag => tag.trim()).filter(Boolean) })
      });
      toast("Memory captured.", { tone: "success" });
      onSaved?.();
      onClose();
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this note.");
      setBusy(false);
    }
  }

  return (
    <EditDialog open title={projectId ? `Capture in ${project?.name ?? projectId}` : "Capture memory"}
      busy={busy} dirty={dirty} primaryLabel="Capture" error={error} onClose={onClose} onSubmit={save}>
      {!projectId && (
        <EditField label="Project" htmlFor="memory-projectId">
          <select class="select" required {...input("projectId")}>
            <option value="">Choose a project</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </EditField>
      )}
      <EditField label="Title" htmlFor="memory-title">
        <input class="input" required {...input("title")} />
      </EditField>
      <EditField label="Content" htmlFor="memory-content">
        <textarea class="textarea" required rows={6} {...input("content")} />
      </EditField>
      <details class="memory-options">
        <summary>Note details</summary>
        <EditField label="Short name" htmlFor="memory-slug">
          <input class="input mono" placeholder={suggested} {...input("slug")} />
        </EditField>
        <EditField label="Type" htmlFor="memory-type">
          <select class="select" {...input("type")}>
            {["Note", "Preference", "Decision", "Project", "Entity"].map(label =>
              <option key={label} value={label.toLowerCase()}>{label}</option>)}
          </select>
        </EditField>
        <EditField label="Tags (comma-separated)" htmlFor="memory-tags">
          <input class="input" {...input("tags")} />
        </EditField>
      </details>
    </EditDialog>
  );
}

import { useEffect, useState } from "preact/hooks";
import type { IsolationPolicy } from "../../../core/agents/isolation/policy.ts";
import { api } from "@ui/data/api.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";

type Approved = { policy: IsolationPolicy; digest: string };
const initial: IsolationPolicy = { version: 1, image: "", network: "none", credentialNames: [], memoryMb: 2048, cpus: 2, pids: 128 };

export function IsolationControl({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [approved, setApproved] = useState<Approved | null>(null);
  const [draft, setDraft] = useState(initial);
  const [names, setNames] = useState("");
  const [preview, setPreview] = useState<{ policy: IsolationPolicy; digest: string; current: string | null } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const endpoint = "/api/projects/" + encodeURIComponent(projectId) + "/isolation";
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(""); setPreview(null); setBusy(true);
    void api<{ approved: Approved | null }>(endpoint).then(result => {
      if (!active || !result) return;
      const current = result.approved;
      setApproved(current); setDraft(current?.policy ?? initial); setNames(current?.policy.credentialNames.join(", ") ?? "");
    }).catch(() => { if (active) setError("Could not load the execution profile."); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [open, endpoint]);
  function change(update: Partial<IsolationPolicy>) { setDraft(value => ({ ...value, ...update })); setPreview(null); }
  async function submit() {
    setBusy(true); setError("");
    try {
      if (!preview) {
        const result = await api<NonNullable<typeof preview>>(endpoint + "/preview", {
          method: "POST", body: JSON.stringify({ ...draft, credentialNames: names.split(",").map(n => n.trim()).filter(Boolean) })
        });
        if (!result) throw Error("Profile preview unavailable.");
        setPreview(result);
      } else {
        await api(endpoint, { method: "PUT", body: JSON.stringify(preview) });
        setOpen(false);
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the profile."); }
    finally { setBusy(false); }
  }
  async function disable() {
    if (!approved) return;
    setBusy(true); setError("");
    try {
      await api(endpoint, { method: "DELETE", body: JSON.stringify({ digest: approved.digest }) });
      setOpen(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not disable the profile."); }
    finally { setBusy(false); }
  }
  return <>
    <button class="btn" type="button" onClick={() => setOpen(true)}>Execution profile</button>
    <EditDialog open={open} title="Execution profile" primaryLabel={preview ? "Approve profile" : "Preview profile"}
      busy={busy} error={error} onClose={() => setOpen(false)} onSubmit={submit}
      {...(approved ? { destructive: { label: "Disable isolation", confirmText: "Allow this project to run on the host?",
        confirmLabel: "Disable isolation", onConfirm: disable } } : {})}>
      {preview ? <div>
        <p>Docker image · {preview.policy.image}</p>
        <p>Network · {preview.policy.network}</p>
        <p>Credential names · {preview.policy.credentialNames.join(", ") || "None"}</p>
        <p>Limits · {preview.policy.memoryMb} MB, {preview.policy.cpus} CPUs, {preview.policy.pids} processes</p>
        <p>Headless Linux containers on Linux or macOS. Interactive turns use headless execution. ACP is unavailable.</p>
        <button class="btn" type="button" onClick={() => setPreview(null)}>Edit profile</button>
      </div> : <>
        <EditField label="Image digest" htmlFor="isolation-image">
          <input id="isolation-image" class="input" value={draft.image} placeholder="repository/image@sha256:…" onInput={e => change({ image: e.currentTarget.value })} />
        </EditField>
        <EditField label="Network" htmlFor="isolation-network">
          <select id="isolation-network" class="select" value={draft.network}
            onChange={e => change({ network: e.currentTarget.value as IsolationPolicy["network"] })}>
            <option value="none">None</option><option value="bridge">Bridge</option>
          </select>
        </EditField>
        <EditField label="Credential variable names" htmlFor="isolation-credentials">
          <input id="isolation-credentials" class="input" value={names} onInput={e => { setNames(e.currentTarget.value); setPreview(null); }} />
        </EditField>
        {(["memoryMb", "cpus", "pids"] as const).map(key => <EditField key={key}
          label={key === "memoryMb" ? "Memory (MB)" : key === "cpus" ? "CPUs" : "Process limit"} htmlFor={"isolation-" + key}>
          <input id={"isolation-" + key} class="input" type="number" step={key === "cpus" ? "0.25" : "1"}
            value={draft[key]} onInput={e => change({ [key]: Number(e.currentTarget.value) })} />
        </EditField>)}
      </>}
    </EditDialog>
  </>;
}

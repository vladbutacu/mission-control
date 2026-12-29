import { useEffect, useRef, useState } from "preact/hooks";
import type { EngineeringControl, EngineeringPreview, EngineeringSettings as Settings } from "../../../../shared/assistant-engineering.ts";

export function EngineeringSettings({ settings, control }: { settings: Settings; control: EngineeringControl }) {
  const [preview, show] = useState<EngineeringPreview | null>(null);
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  async function run(action: "preview" | "confirm" | "revoke", ref: string) {
    if (busy) return;
    wait(true);
    fail(false);
    try {
      const result = await control({ action, ref });
      if (!active.current) return;
      if (action === "preview" && !result) throw Error("Missing preview");
      show(action === "preview" ? result : null);
    } catch {
      if (active.current) { show(null); fail(true); }
    } finally {
      if (active.current) wait(false);
    }
  }
  return <section aria-label="Project read access">
    <h2>Project read access</h2>
    <p>Model destination: {settings.destination}</p>
    <p>Changing access opens a separate chat history.</p>
    {!settings.projects.length && <p>No projects available.</p>}
    <ul>{settings.projects.map(project => <li key={project.ref}>
      <span>{project.name}</span>{" "}
      <button disabled={busy} onClick={() => void run(project.granted ? "revoke" : "preview", project.ref)}>
        {project.granted ? "Revoke access" : "Review access"}
      </button>
    </li>)}</ul>
    {preview && <section aria-label="Review project access">
      <h3>{preview.name}</h3>
      <p>Model destination: {preview.destination}</p>
      <ul>{preview.fields.map(field => <li key={field}>{field}</li>)}</ul>
      <button disabled={busy} onClick={() => void run("confirm", preview.ref)}>Grant read access</button>{" "}
      <button disabled={busy} onClick={() => show(null)}>Cancel</button>
    </section>}
    {error && <p role="alert">Couldn’t update project access. Refresh and try again.</p>}
  </section>;
}

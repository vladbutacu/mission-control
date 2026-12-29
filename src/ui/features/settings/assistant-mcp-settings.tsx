import { useEffect, useRef, useState } from "preact/hooks";
import type { McpDiscovery, McpInput, McpKind, McpReview, McpSource } from "../../../shared/assistant-mcp.ts";
import { api } from "@ui/data/api.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList, FactRow } from "@ui/shared/components/edit-row.js";

type Action = "list" | "discover" | "probe" | "enable" | "remove";
export type McpCall = (action: Action, body?: unknown) => Promise<unknown>;

const request: McpCall = (action, body) => api(
  "/api/assistant/mcp" + (action === "list" ? "" : "/" + action),
  action === "list" ? { cache: "no-store" } : { method: "POST", cache: "no-store", body: JSON.stringify(body) }
);

function initial(): McpInput {
  const start = new Date();
  const end = new Date(start.getTime() + 7 * 86400000);
  return { endpoint: "", account: "", resource: "", kind: "task", start: start.toISOString(), end: end.toISOString() };
}

function Setup({ call, close, saved }: { call: McpCall; close: () => void; saved: () => void }) {
  const [input, setInput] = useState(initial);
  const [discovery, discover] = useState<McpDiscovery>();
  const [tool, select] = useState("");
  const [review, show] = useState<McpReview>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const lock = useRef(false);

  function field(key: keyof McpInput, value: string) {
    setInput(previous => ({ ...previous, [key]: value }));
    discover(undefined);
    select("");
    show(undefined);
  }
  async function submit() {
    if (lock.current) return;
    if (discovery && !review && !tool) return;
    lock.current = true;
    wait(true);
    fail("");
    try {
      if (review) {
        await call("enable", { review: review.review });
        saved();
        close();
      } else if (discovery) {
        const result = await call("probe", { input, tool }) as McpReview | null;
        if (!result?.review) throw Error("The read could not be reviewed.");
        show(result);
        setInput(previous => {
          const { credential: _credential, ...rest } = previous;
          return rest;
        });
      } else {
        const result = await call("discover", input) as McpDiscovery | null;
        if (!result || !Array.isArray(result.tools)) throw Error("Discovery failed.");
        discover(result);
      }
    } catch (reason) {
      fail(reason instanceof Error ? reason.message : "The MCP request failed.");
    } finally {
      lock.current = false;
      wait(false);
    }
  }

  return <EditDialog open title={review ? "Review MCP read" : "Add MCP source"} busy={busy} error={error}
    primaryLabel={review ? "Enable read access" : discovery ? "Test read" : "Discover tools"}
    onClose={close} onSubmit={submit}>
    {review ? <>
      <EditRowList>
        <FactRow label="Server" value={review.identity} />
        <FactRow label="Endpoint" value={input.endpoint} />
        <FactRow label="Account" value={input.account} />
        <FactRow label="Resource" value={input.resource} />
        <FactRow label="Read tool" value={review.tool} />
        <FactRow label="Destination" value={review.destination} />
      </EditRowList>
      <h3>Sample</h3>
      {review.partial && <p role="status">Partial sample</p>}
      {review.sample.length ? <ul>{review.sample.map(entry => <li key={entry.id}>
        <bdi>{entry.id}</bdi> · {entry.start} · {entry.status}
      </li>)}</ul> : <p>No records in the sample.</p>}
    </> : discovery ? <>
      <EditRowList><FactRow label="Server" value={discovery.identity} /></EditRowList>
      <label>Read tool
        <select value={tool} onChange={event => select(event.currentTarget.value)}>
          <option value="">Select a supported read</option>
          {discovery.tools.filter(item => item.supported).map(item =>
            <option key={item.name} value={item.name}>{item.name}</option>)}
        </select>
      </label>
      {!discovery.tools.some(item => item.supported) && <p role="status">No supported reads found.</p>}
      <button class="btn" type="button" onClick={() => { discover(undefined); select(""); }}>Back</button>
    </> : <fieldset disabled={busy}>
      <label>HTTPS endpoint<input required type="url" value={input.endpoint}
        onInput={event => field("endpoint", event.currentTarget.value)} /></label>
      <label>Access token (optional)<input type="password" autoComplete="new-password" value={input.credential ?? ""}
        onInput={event => field("credential", event.currentTarget.value)} /></label>
      <label>Account<input required value={input.account} onInput={event => field("account", event.currentTarget.value)} /></label>
      <label>Resource<input required value={input.resource} onInput={event => field("resource", event.currentTarget.value)} /></label>
      <label>Record type<select value={input.kind} onChange={event => field("kind", event.currentTarget.value as McpKind)}>
        <option value="task">Tasks</option><option value="appointment">Appointments</option>
      </select></label>
      <label>Start (UTC ISO 8601)<input required value={input.start} onInput={event => field("start", event.currentTarget.value)} /></label>
      <label>End (UTC ISO 8601)<input required value={input.end} onInput={event => field("end", event.currentTarget.value)} /></label>
    </fieldset>}
  </EditDialog>;
}

export function McpSettings({ call = request }: { call?: McpCall }) {
  const [sources, setSources] = useState<McpSource[]>([]);
  const [adding, add] = useState(false);
  const [selected, select] = useState<McpSource>();
  const [error, fail] = useState("");
  const [revision, refresh] = useState(0);
  const [busy, wait] = useState(false);
  useEffect(() => {
    let current = true;
    void call("list").then(result => {
      if (!Array.isArray(result)) throw Error("Invalid source list");
      if (current) { setSources(result as McpSource[]); fail(""); }
    }).catch(() => { if (current) fail("Couldn’t load MCP sources."); });
    return () => { current = false; };
  }, [call, revision]);
  const reload = () => refresh(value => value + 1);
  async function remove() {
    if (!selected || busy) return;
    wait(true);
    fail("");
    try {
      await call("remove", { id: selected.id });
      select(undefined);
      reload();
    } catch {
      fail("Couldn’t remove the source.");
    } finally { wait(false); }
  }
  return <EditRowList title="MCP sources" actions={<button class="btn" type="button" onClick={() => add(true)}>Add MCP source</button>}>
    {error && <div role="alert">{error} <button class="btn" type="button" onClick={reload}>Retry</button></div>}
    {sources.map(source => <EditRow key={source.id} label={source.identity} value={source.state === "active" ? "Read only" : "Review required"}
      hint={source.account + " · " + source.resource} onOpen={() => select(source)} />)}
    {adding && <Setup call={call} close={() => add(false)} saved={reload} />}
    {selected && <EditDialog open title="MCP source" busy={busy} error={error} onClose={() => { select(undefined); fail(""); }}
      destructive={{ label: "Remove source", confirmText: "Remove this source and revoke Sam’s access?", confirmLabel: "Remove", onConfirm: remove }}
      readOnly>
      <EditRowList>
        <FactRow label="Endpoint" value={selected.endpoint} />
        <FactRow label="Account" value={selected.account} />
        <FactRow label="Authentication" value={selected.authenticated ? "Authenticated" : "None"} />
        <FactRow label="Resource" value={selected.resource} />
        <FactRow label="Read tool" value={selected.tool} />
        <FactRow label="Destination" value={selected.destination} />
        <FactRow label="Last successful test" value={selected.testedAt} />
      </EditRowList>
      {selected.state === "review" && <p>Remove and add this source again to review its access.</p>}
    </EditDialog>}
  </EditRowList>;
}

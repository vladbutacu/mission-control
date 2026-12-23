import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AssistSettings, ProviderInput, ProviderReview } from "../../../shared/assistant-settings.ts";
import { assistantChanged, assistantDashboardUrl } from "@ui/app/assistant-capability.js";
import { ui } from "@ui/app/state.js";
import { queries } from "@ui/data/queries.js";
import { useQuery } from "@ui/data/use-query.js";
import { api } from "@ui/data/api.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList, FactRow } from "@ui/shared/components/edit-row.js";
import { Advanced, Facts, initial, providerLabel, ProviderForm } from "./assistant-fields.js";
import { AssistantSources } from "./assistant-sources.js";
import "./assistant.css";

const path = "/api/assistant/settings";

async function post<T>(action: string, value: ProviderInput | { review: string }) {
  const result = await api<T>(path + "/" + action, { method: "POST", cache: "no-store", body: JSON.stringify(value) });
  if (!result) throw Error("Missing provider response.");
  return result;
}

function Editor({ data, close }: { data: AssistSettings; close: (next?: AssistSettings) => void }) {
  const [draft, setDraft] = useState(() => initial(data));
  const [review, show] = useState<ProviderReview>();
  const [busy, wait] = useState(false);
  const [error, report] = useState("");
  const [tested, test] = useState(false);
  const pending = useRef(false);
  const back = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLFieldSetElement>(null);

  useLayoutEffect(() => {
    if (review) back.current?.focus();
    else controls.current?.querySelector("select")?.focus();
  }, [review]);

  function update(next: ProviderInput) {
    setDraft(next);
    report("");
    test(false);
  }
  async function submit(action: "test" | "preview" | "apply") {
    if (pending.current) return;
    pending.current = true;
    wait(true);
    report("");
    test(false);
    try {
      if (action === "apply" && review) {
        const next = await post<AssistSettings>("apply", { review: review.review });
        close(next);
        assistantChanged();
      } else if (action === "preview") {
        show(await post<ProviderReview>("preview", draft));
      } else if (action === "test") {
        const result = await post<{ ok: boolean }>("test", draft);
        if (!result.ok) throw Error("Connection failed.");
        test(true);
      }
    } catch (reason) {
      show(undefined);
      report(reason instanceof Error ? reason.message : "Couldn’t update Assistant.");
    } finally {
      pending.current = false;
      wait(false);
    }
  }

  return <EditDialog open title={review ? "Review provider" : data.current ? "Edit provider" : "Set up Assistant"}
    primaryLabel={review ? "Save" : "Preview"} onClose={() => close()} busy={busy} error={error}
    onSubmit={() => submit(review ? "apply" : "preview")}
    advanced={!review && draft.source !== "configured" && <fieldset class="provider-fields" disabled={busy}>
      <Advanced draft={draft} update={update} />
    </fieldset>}>
    {review ? <>
      <EditRowList>
        <FactRow label="Provider" value={providerLabel(review.next)} />
        <Facts value={review.next} />
      </EditRowList>
      {review.changed && <p class="provider-notice">
        {data.current && "Your existing chats and memories stay with the previous setup. "}
        Share Gmail and Calendar separately with each provider.
      </p>}
      <button ref={back} class="btn provider-back" type="button" disabled={busy} onClick={() => show(undefined)}>Back</button>
    </> : <fieldset ref={controls} class="provider-fields" disabled={busy}>
      <ProviderForm data={data} draft={draft} update={update} />
      <div class="provider-test">
        <button type="button" class="btn" onClick={event => {
          if (event.currentTarget.form?.reportValidity()) void submit("test");
        }}>Test connection</button>
        <span role="status">{tested ? "Connected" : "Synthetic data only"}</span>
      </div>
    </fieldset>}
  </EditDialog>;
}

export function AssistantSettings() {
  if (document.documentElement.classList.contains("is-demo")) {
    return <a class="btn" href="?sam">Try Sam with made-up data</a>;
  }
  const local = assistantDashboardUrl();
  return local ? <a class="btn" href={local}>Open Assistant settings at 127.0.0.1</a> : <ProviderSettings />;
}

function ProviderSettings() {
  const providerKey = ["settings", "assistant", ui.viewerOrigin] as const;
  const [editing, edit] = useState<AssistSettings>();
  const [sourceRevision, reloadSources] = useState(0);
  const { data, error, refetch } = useQuery({
    queryKey: providerKey,
    queryFn: async ({ signal }) => {
      const result = await api<AssistSettings>(path, { signal, cache: "no-store" });
      if (!result) throw Error("Missing provider settings.");
      return result;
    },
  });
  useEffect(() => {
    function refresh() {
      reloadSources(value => value + 1);
      void refetch();
    }
    document.addEventListener("harness:assistant-remote", refresh);
    return () => document.removeEventListener("harness:assistant-remote", refresh);
  }, [refetch]);

  const current = data?.current;
  return <div class="assistant-settings">
    {error && <div role="alert">{error.message} <button type="button" class="btn" onClick={() => void refetch()}>Retry</button></div>}
    <EditRowList title="Inference">
      {!data && !error && <div class="edit-row is-static" aria-busy="true">Provider</div>}
      {data && (current ? <>
        <EditRow label="Provider" value={providerLabel(current)} onOpen={() => edit(data)} />
        <Facts value={current} />
      </> : data.unavailable === "configuration" ? <div class="edit-row is-static" role="alert">
        Check the Sam startup file and restart Mission Control.
      </div> : <div class="edit-row is-static provider-setup">
        {data.unavailable ? <span class="edit-row-main" role="alert">Saved provider unavailable</span>
          : <span class="edit-row-main">Not configured</span>}
        <button type="button" class="btn btn-primary" onClick={() => edit(data)}>
          {data.unavailable ? "Choose provider" : "Set up Assistant"}
        </button>
      </div>)}
    </EditRowList>
    <AssistantSources key={ui.viewerOrigin + "/" + sourceRevision} />
    {editing && <Editor data={editing} close={next => {
      if (next) {
        void queries.cancelQueries({ queryKey: providerKey });
        queries.setQueryData(providerKey, next);
        reloadSources(value => value + 1);
      }
      edit(undefined);
    }} />}
  </div>;
}

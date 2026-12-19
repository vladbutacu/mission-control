import type { AssistSettings, ProviderFields, ProviderInput } from "../../../shared/assistant-settings.ts";
import { EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { FactRow } from "@ui/shared/components/edit-row.js";

type Source = ProviderFields["source"];
type Effective = NonNullable<AssistSettings["current"]>;
const protocols = { "openai-responses": "Responses", "openai-completions": "Chat Completions" };
const efforts = ["minimal", "low", "medium", "high", "xhigh"] as const;

export function providerLabel(value: ProviderFields) {
  return value.source === "pi" ? "Pi · " + value.piProvider : value.name || (value.source === "configured" ? "Startup configuration" : "Custom endpoint");
}

export function Facts({ value }: { value: Effective }) {
  return <>
    <FactRow label="Model" value={value.model} />
    <FactRow label="Protocol" value={protocols[value.api]} />
    <FactRow label="Destination" value={value.baseUrl} />
    <FactRow label="Credential" value={value.credential ? "Configured" : "None"} />
    <FactRow label="Time zone" value={value.timeZone} />
  </>;
}

export function initial(data: AssistSettings, source: Source = data.current?.source ?? (data.profiles.length ? "pi" : "endpoint")): ProviderInput {
  const { current, configured, profiles, revision } = data;
  const saved = current?.source === source ? current : source === "configured" ? configured : undefined;
  if (saved) {
    const { credential: _credential, ...fields } = saved;
    return { ...fields, source, revision };
  }
  const timeZone = current?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (source === "pi" && profiles[0]) return { source, ...profiles[0], revision, timeZone };
  return { source: "endpoint", api: "openai-completions", model: "", baseUrl: "", timeZone, revision };
}

type Form = { draft: ProviderInput; update: (value: ProviderInput) => void };

export function Advanced({ draft, update }: Form) {
  return <EditGroup>
    {(["maxTokens", "contextWindow"] as const).map(key =>
      <EditField label={key === "maxTokens" ? "Maximum output tokens" : "Context window (tokens)"} htmlFor={"assistant-" + key}>
        <input id={"assistant-" + key} class="input" type="number" min={1} value={draft[key] ?? ""}
          onInput={event => {
            const next = { ...draft };
            if (event.currentTarget.value) next[key] = event.currentTarget.valueAsNumber;
            else delete next[key];
            update(next);
          }} />
      </EditField>)}
    <EditField label="Reasoning effort" htmlFor="assistant-effort">
      <select class="select" id="assistant-effort" value={draft.reasoning ?? ""} onChange={event => {
        const next = { ...draft };
        const value = efforts.find(level => level === event.currentTarget.value);
        if (value) next.reasoning = value;
        else delete next.reasoning;
        update(next);
      }}>
        <option value="">Provider default</option>
        {efforts.map(level => <option value={level}>{level}</option>)}
      </select>
    </EditField>
  </EditGroup>;
}

function needsPermission(base: string) {
  if (!URL.canParse(base)) return false;
  const url = new URL(base);
  return url.protocol === "http:" && !/^(?:localhost|\[::1\]|127\.\d+\.\d+\.\d+)$/.test(url.hostname);
}

export function ProviderForm({ data, draft, update }: Form & { data: AssistSettings }) {
  const { current, profiles } = data;
  const { source, baseUrl, model, api, timeZone, revision } = draft;
  const saved = current?.source === "endpoint" && current.credential && current.baseUrl === baseUrl &&
    current.api === api && current.model === model && current.name === draft.name;
  const index = profiles.findIndex(p => p.model === model && p.piProvider === draft.piProvider && p.baseUrl === baseUrl && p.api === api);
  function identity(patch: Partial<ProviderFields>) {
    const next = { ...draft, ...patch };
    delete next.apiKey;
    delete next.clearKey;
    if (!next.name) delete next.name;
    if (patch.baseUrl !== undefined) delete next.allowInsecureHttp;
    update(next);
  }
  return <EditGroup>
    <EditField label="Source" htmlFor="assistant-source">
      <select class="select" id="assistant-source" value={source}
        onChange={event => update(initial(data, event.currentTarget.value as Source))}>
        {(profiles.length > 0 || current?.source === "pi") && <option value="pi">Pi profile</option>}
        <option value="endpoint">Custom endpoint</option>
        {data.configured && <option value="configured">Startup configuration</option>}
      </select>
    </EditField>
    {source === "configured" && data.configured && <Facts value={data.configured} />}
    {source === "pi" && <>
      <EditField label="Pi profile" htmlFor="assistant-profile">
        <select class="select" id="assistant-profile" value={String(index)} onChange={event => {
          const profile = profiles[Number(event.currentTarget.value)];
          if (profile) update({ ...profile, source, timeZone, revision });
        }}>
          {index < 0 && <option value="-1">{draft.piProvider} · {model}</option>}
          {profiles.map((profile, i) => <option value={String(i)}>{profile.piProvider} · {profile.model}</option>)}
        </select>
      </EditField>
      <FactRow label="Destination" value={baseUrl} />
      <FactRow label="Protocol" value={protocols[api]} />
    </>}
    {source === "endpoint" && <>
      <EditField label="Provider name" htmlFor="assistant-name">
        <input class="input" id="assistant-name" value={draft.name ?? ""} onInput={e => identity({ name: e.currentTarget.value })} />
      </EditField>
      <EditField label="Base URL" htmlFor="assistant-url">
        <input class="input" id="assistant-url" type="url" required autoComplete="off" value={baseUrl}
          onInput={e => identity({ baseUrl: e.currentTarget.value })} />
      </EditField>
      <EditField label="Protocol" htmlFor="assistant-api">
        <select class="select" id="assistant-api" value={api} onChange={e => identity({ api: e.currentTarget.value as ProviderFields["api"] })}>
          <option value="openai-completions">Chat Completions</option>
          <option value="openai-responses">Responses</option>
        </select>
      </EditField>
      <EditField label="Model" htmlFor="assistant-model">
        <input class="input" id="assistant-model" required value={model} onInput={e => identity({ model: e.currentTarget.value })} />
      </EditField>
      <EditField label="API key" htmlFor="assistant-key" hint={saved && !draft.clearKey ? "Leave blank to keep the saved key." : null}>
        <input class="input" type="password" autoComplete="new-password" id="assistant-key" disabled={draft.clearKey}
          value={draft.apiKey ?? ""} onInput={e => {
            const next: ProviderInput = { ...draft, apiKey: e.currentTarget.value };
            if (!next.apiKey) delete next.apiKey;
            update(next);
          }} />
      </EditField>
      {saved && !draft.apiKey && <label><input type="checkbox" checked={!!draft.clearKey}
        onChange={e => update({ ...draft, clearKey: e.currentTarget.checked })} /> Remove saved key</label>}
    </>}
    {source !== "configured" && <>
      <EditField label="Time zone" htmlFor="assistant-zone">
        <input class="input" id="assistant-zone" required value={timeZone} onInput={e => update({ ...draft, timeZone: e.currentTarget.value })} />
      </EditField>
      {needsPermission(baseUrl) && <label><input type="checkbox" required checked={!!draft.allowInsecureHttp}
        onChange={e => update({ ...draft, allowInsecureHttp: e.currentTarget.checked })} /> Allow unencrypted HTTP to this destination</label>}
    </>}
  </EditGroup>;
}

import { useEffect, useState } from "preact/hooks";
import "./slack-inbox.css";
import type { SlackInput, SlackMention, SlackResponse, SlackSettings } from "../../../../shared/assistant-slack.ts";

export function SlackInbox({ settings, command }: {
  settings: SlackSettings;
  command: (input: SlackInput) => Promise<SlackResponse>;
}) {
  const [current, setCurrent] = useState(settings);
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<SlackResponse["preview"]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [interactive, setInteractive] = useState(false);
  const [monitoring, setMonitoring] = useState(false);
  const [active, setActive] = useState<SlackMention>();
  const [thread, setThread] = useState<NonNullable<SlackResponse["thread"]>>([]);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function closeMention() {
    setActive(undefined); setThread([]); setAnswer(""); setDraft(""); setQuestion("");
  }
  function update(next: SlackSettings) {
    setCurrent(next);
    if (!active) return;
    const mention = next.mentions.find(item => item.id === active.id);
    if (!next.connected || !mention || mention.dismissed) return closeMention();
    setActive(mention);
    if (!next.interactive || mention.text !== active.text || mention.replies !== active.replies) {
      setThread([]); setAnswer(""); setQuestion("");
    }
  }
  useEffect(() => update(settings), [settings]);
  async function run(input: SlackInput) {
    if (busy) return undefined;
    setBusy(true); setError("");
    try {
      const result = await command(input);
      if (result.settings) update(result.settings);
      if (result.error) { setError(result.error); return result; }
      if (result.thread) setThread(result.thread);
      if (result.answer !== undefined) setAnswer(result.answer);
      return result;
    } catch { setError("Slack could not complete this action. Refresh and retry."); return undefined; }
    finally { setBusy(false); }
  }
  async function connect(event: Event) {
    event.preventDefault();
    const result = await run({ action: "preview", token });
    if (result?.preview) { setPreview(result.preview); setSelected([]); }
  }
  async function confirm() {
    if (!preview || !selected.length) return;
    const result = await run({ action: "connect", review: preview.review, channelIds: selected, interactive, monitoring });
    if (result?.settings) { setPreview(undefined); setToken(""); }
  }
  async function openMention(mention: SlackMention) {
    setActive(mention); setDraft(mention.draft ?? ""); setAnswer(""); setQuestion(""); setThread([]);
    if (current.interactive) await run({ action: "thread", revision: current.revision, id: mention.id });
  }
  return <section class="slack-inbox" aria-label="Private Slack inbox">
    <header><h2>Slack inbox</h2>{current.connected && <button type="button" disabled={busy || (!current.interactive && !current.monitoring)} onClick={() => void run({ action: "refresh", revision: current.revision })}>Refresh</button>}</header>
    {error && <p role="alert">{error}</p>}

    {preview ? <div class="slack-preview">
      <h3>Review connection</h3>
      <p>Model destination · {preview.destination}</p>
      <p>Workspace · {preview.workspace}</p>
      <p>Account · {preview.account}</p>
      <p>Choose up to 15 channels. Discuss sends the selected thread to this model.</p>
      <fieldset><legend>Channels</legend>{preview.channels.map(channel => <label key={channel.id}>
        <input type="checkbox" checked={selected.includes(channel.id)} onChange={event => setSelected(event.currentTarget.checked ? [...selected, channel.id] : selected.filter(id => id !== channel.id))} />
        {channel.name}{channel.private ? " · private" : ""}
      </label>)}</fieldset>
      <label><input type="checkbox" checked={interactive} onChange={event => setInteractive(event.currentTarget.checked)} /> Allow reading selected threads and discussing them with Sam</label>
      <label><input type="checkbox" checked={monitoring} onChange={event => setMonitoring(event.currentTarget.checked)} /> Monitor selected channels in the background</label>
      <div class="buttons"><button type="button" disabled={busy || !selected.length} onClick={() => void confirm()}>Connect selected channels</button>
        <button type="button" disabled={busy} onClick={() => { setPreview(undefined); setToken(""); }}>Cancel</button></div>
    </div> : !current.connected ? <details class="slack-connect">
      <summary>Connect Slack</summary>
      <form onSubmit={event => void connect(event)}>
        <p>Slack search follows this account’s search filters and can combine nearby matches. Use a user token with read-only <code>channels:read</code>, <code>groups:read</code>, <code>search:read</code>, <code>channels:history</code> and <code>groups:history</code> scopes.</p>
        <label>Slack user token<input type="password" autoComplete="off" value={token} onInput={event => setToken(event.currentTarget.value)} required /></label>
        <button type="submit" disabled={busy}>Preview Slack access</button>
      </form>
    </details> : <>
      <p>Coverage · {current.state}{current.checkedAt ? ` · checked ${new Date(current.checkedAt).toLocaleString()}` : ""}</p>
      <small class="slack-search-caveat">Slack search may filter or group mentions.</small>
      {current.error && <p role="status">{current.error}</p>}
      <details class="slack-settings"><summary>Slack settings · {current.workspace}</summary>
        <p>Model destination · {current.destination}</p>
        <fieldset disabled={busy}><legend>Selected channels, up to 15</legend>{current.channels.map(channel => <label key={channel.id}>
          <input type="checkbox" checked={current.selected.includes(channel.id)} onChange={event => {
            const ids = event.currentTarget.checked ? [...current.selected, channel.id] : current.selected.filter(id => id !== channel.id);
            void run({ action: "configure", revision: current.revision, channelIds: ids, interactive: current.interactive, monitoring: current.monitoring });
          }} />{channel.name}
        </label>)}</fieldset>
        <label><input type="checkbox" checked={current.interactive} onChange={event => void run({ action: "configure", revision: current.revision, channelIds: current.selected, interactive: event.currentTarget.checked, monitoring: current.monitoring })} /> Interactive reading</label>
        <label><input type="checkbox" checked={current.monitoring} onChange={event => void run({ action: "configure", revision: current.revision, channelIds: current.selected, interactive: current.interactive, monitoring: event.currentTarget.checked })} /> Background monitoring</label>
        <button type="button" disabled={busy} onClick={() => void run({ action: "disconnect", revision: current.revision })}>Disconnect and remove private messages</button>
      </details>
      <div class={`slack-layout${active ? " slack-layout--selected" : ""}`}><div class="slack-mentions" role="group" aria-label="Slack mentions">{current.mentions.filter(item => !item.dismissed).map(item => <button type="button" disabled={busy} key={item.id} aria-current={active?.id === item.id ? "true" : undefined} onClick={() => void openMention(item)}>
        <strong>#{item.channelName}</strong><small>{item.author} · {new Date(item.at).toLocaleString()}</small><span>{item.text}</span>
      </button>)}</div>
        {active && <article>
          <button type="button" class="slack-back" disabled={busy} onClick={closeMention}>Back to mentions</button>
          <header><h3>#{active.channelName}</h3><a href={active.url} target="_blank" rel="noopener noreferrer">Open in Slack</a></header>
          {thread.map((message, index) => <div class="slack-message" key={`${message.at}-${index}`}><small>{message.userId} · {new Date(message.at).toLocaleString()}</small><p>{message.text}</p></div>)}
          {current.interactive && <form onSubmit={event => { event.preventDefault(); void run({ action: "discuss", revision: current.revision, id: active.id, question }); }}>
            <label>Ask Sam about this thread<textarea value={question} maxLength={4000} onInput={event => setQuestion(event.currentTarget.value)} required /></label>
            <small>Send this thread and question to {current.destination}</small>
            <button type="submit" disabled={busy}>Discuss with Sam</button>
            {answer && <p class="slack-answer" role="status">{answer}</p>}
          </form>}
          <label>Private reply draft<textarea value={draft} maxLength={8000} onInput={event => setDraft(event.currentTarget.value)} /></label>
          <button type="button" disabled={busy} onClick={() => void run({ action: "draft", revision: current.revision, id: active.id, text: draft })}>Save draft locally</button>
          <button type="button" disabled={busy} onClick={() => void run({ action: "dismiss", revision: current.revision, id: active.id })}>Dismiss</button>
        </article>}
      </div>
    </>}
  </section>;
}

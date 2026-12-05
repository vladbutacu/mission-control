import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { EditRowList, FactRow } from "@ui/shared/components/edit-row.js";
import { chatGptSettingsLink } from "@harness/core/native-agent/settings-link.ts";

type PlanStatus = { connected: boolean; message: string };

function usePlanStatus() {
  const [status, setStatus] = useState<PlanStatus | null>(null);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const response = await api<PlanStatus>("/api/native-agent/status");
        if (active && response) setStatus(response);
      } catch {
        if (active) setStatus({ connected: false, message: "Couldn’t check the ChatGPT connection." });
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return status;
}

export function ChatGptConnectionWarning({ ticket, blockedReason }: { ticket: string; blockedReason?: string }) {
  const status = usePlanStatus();
  const providerError = blockedReason?.match(
    /No model is available for this ChatGPT plan|ChatGPT[^\n.]*(?:quota|rate limit|expired|permission (?:denied|is missing)|authorization failed|stopped the response)[^\n.]*/i
  )?.[0];
  if (!providerError && (!status || status.connected)) return null;
  let message = providerError || status?.message;
  if (message === "Continue with ChatGPT to use your plan.") message = "ChatGPT isn’t connected.";
  return (
    <div class="settings-notice is-warn" role="status">
      <p>
        {message} <a href={chatGptSettingsLink + "&ticket=" + encodeURIComponent(ticket)}>Open agent settings</a>
      </p>
    </div>
  );
}

export function ChatGptPlanSettings() {
  const status = usePlanStatus();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (status?.connected) setNotice("");
  }, [status]);
  async function connect() {
    setBusy(true);
    try {
      const ticket = new URLSearchParams(location.hash.split("?")[1]).get("ticket");
      await api("/api/native-agent/sign-in", { method: "POST", body: JSON.stringify(ticket ? { ticket } : {}) });
      setNotice("Finish signing in in your browser.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Couldn’t start ChatGPT sign-in.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <EditRowList
      title="ChatGPT plan"
      actions={
        <button class="btn btn-sm" type="button" disabled={busy || !status} onClick={() => void connect()}>
          {status?.connected ? "Reconnect ChatGPT" : "Continue with ChatGPT"}
        </button>
      }
    >
      <FactRow label="Connection" value={<span role="status">{notice || status?.message || "Checking…"}</span>} />
    </EditRowList>
  );
}

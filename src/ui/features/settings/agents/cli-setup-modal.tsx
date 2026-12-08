import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { TerminalPane, type TerminalSessionInfo } from "@ui/shared/components/terminal-pane.js";
import type { AgentToolConfig } from "../../../../core/agents/config/types.ts";
import { setupShellCommand, type ToolSetupMode } from "./tool-setup.js";

const FREEHAND_LOGINS = [
  ["Continue with ChatGPT", "freehand login chatgpt --default"],
  ["Sign in with GitHub Copilot", "freehand login copilot --default"],
  ["Use an OpenAI API key", "freehand login openai --default"],
  ["Use an Anthropic API key", "freehand login anthropic --default"]
] as const;

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

export function AgentCliSetupModal({
  tool,
  mode,
  open,
  onClose,
  onProbed
}: {
  tool: AgentToolConfig;
  mode: ToolSetupMode;
  open: boolean;
  onClose: () => void;
  onProbed?: (toolId: string) => void;
}) {
  const sessionIdRef = useRef<string | undefined>(undefined);
  const finishingRef = useRef(false);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const chooseProvider = mode === "login" && tool.id === "freehand";
  const [providerCommand, setProviderCommand] = useState<string>();
  const command = chooseProvider ? providerCommand : setupShellCommand(tool, mode);

  useEffect(() => {
    if (!open) {
      setSessionId(undefined);
      setError(null);
      finishingRef.current = false;
      return;
    }

    if (!command) return;

    let cancelled = false;
    void (async () => {
      try {
        const session = await api<TerminalSessionInfo>("/api/terminal/sessions", {
          method: "POST",
          body: JSON.stringify({
            kind: "shell",
            label: `${mode}:${tool.id}`,
            cols: 100,
            rows: 28
          })
        });
        if (cancelled) {
          if (session?.id) {
            void api(`/api/terminal/sessions/${session.id}`, { method: "DELETE" }).catch(() => undefined);
          }
          return;
        }
        if (!session?.id) {
          throw new Error("Terminal session was not created.");
        }
        sessionIdRef.current = session.id;
        setSessionId(session.id);
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "Failed to open terminal.";
          setError(message);
          toast(message, { tone: "error" });
        }
      }
    })();

    return () => {
      cancelled = true;
      const id = sessionIdRef.current;
      sessionIdRef.current = undefined;
      if (id) {
        void api(`/api/terminal/sessions/${id}`, { method: "DELETE" }).catch(() => undefined);
      }
    };
  }, [open, tool.id, mode, command]);

  async function finish(): Promise<void> {
    if (finishingRef.current) return;
    finishingRef.current = true;
    const id = sessionIdRef.current;
    sessionIdRef.current = undefined;
    setSessionId(undefined);
    if (id) {
      try {
        await api(`/api/terminal/sessions/${id}`, { method: "DELETE" });
      } catch {
        /* ignore */
      }
    }
    onProbed?.(tool.id);
    refresh();
    onClose();
  }

  const title = mode === "install" ? `Install ${tool.displayName}` : `Log in to ${tool.displayName}`;

  return (
    <EditDialog open={open} title={title} readOnly onClose={() => void finish()}>
      {mode === "install" && tool.setup?.docsUrl ? (
        <p class="cli-setup-docs">
          <a href={tool.setup.docsUrl} target="_blank" rel="noreferrer">Installation docs</a>
        </p>
      ) : null}
      {error ? <p class="cli-setup-error">{error}</p> : null}
      {chooseProvider && !command ? (
        <div class="settings-inline-actions">
          {FREEHAND_LOGINS.map(([label, login]) => (
            <button type="button" class="btn" key={login} onClick={() => setProviderCommand(login)}>{label}</button>
          ))}
          <a href="https://github.com/microsoft/FreeHand/blob/main/docs/copilot.md#install-and-sign-in" target="_blank" rel="noreferrer">Copilot setup</a>
          <a href="https://github.com/microsoft/FreeHand#models-and-providers" target="_blank" rel="noreferrer">More providers</a>
        </div>
      ) : (
        <div class="cli-setup-term">
          <TerminalPane sessionId={sessionId} active={open} bootstrapCommand={command} />
        </div>
      )}
    </EditDialog>
  );
}

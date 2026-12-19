import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { uuid, type Proposal } from "../../../shared/assistant-simulation.ts";

type Preview = Pick<Proposal, "revision" | "destination" | "from" | "detail"> & { confirmationId: string };
type Operation = "preview" | "confirm" | "cancel";
type Result = "saved" | "cancelled" | "failed";

export function ProposedReply({ proposal, sessionId }: { proposal: Proposal; sessionId: string | undefined }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    if (preview || result) title.current?.focus();
  }, [preview, result]);

  async function submit(operation: Operation) {
    if (!sessionId || sending.current || (operation !== "preview" && !preview)) return;
    sending.current = true;
    setPending(true);
    setResult(null);
    const body = {
      version: 1, operation, sessionId, proposalId: proposal.id, expectedRevision: proposal.revision,
      confirmationId: preview?.confirmationId
    };
    try {
      const response = await api<Partial<Preview> & { status?: string }>("/api/assistant/action", {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
      });
      if (operation === "preview" && response) {
        const { confirmationId, revision, from, destination, detail } = response;
        if (typeof confirmationId === "string" && uuid(confirmationId) && revision === proposal.revision &&
            from === proposal.from && destination === proposal.destination && detail === proposal.detail) {
          setPreview({ confirmationId, revision, from, destination, detail });
          return;
        }
      }
      const expected = operation === "confirm" ? "saved" : "cancelled";
      setResult(operation !== "preview" && response?.status === expected && response.confirmationId === preview?.confirmationId ? expected : "failed");
    } catch {
      setResult("failed");
    } finally {
      if (operation !== "preview") setPreview(null);
      setPending(false);
      sending.current = false;
    }
  }

  const reply = preview ?? proposal;
  return <div class="detail">
    <div class="between">
      <h2 ref={title} tabIndex={-1}>{preview ? "Save this local draft?" : "Proposed reply"}</h2>
      <small>{preview ? `Version ${preview.revision}` : proposal.freshness}</small>
    </div>
    <small>To {reply.destination}<br />From {reply.from}</small>
    <p style={{ whiteSpace: "pre-wrap" }}>{reply.detail}</p>
    {preview && <small>Only the simulator will store this draft. No email will be sent.</small>}
    {result === "saved" && <p role="status">Local draft saved in the simulator.</p>}
    {result === "cancelled" && <p role="status">Review cancelled.</p>}
    {result === "failed" && <p role="alert">Couldn’t verify the draft status. Review it again.</p>}
    {sessionId && result !== "saved" && <div class="buttons" aria-busy={pending}>
      {preview ? <>
        <button disabled={pending} onClick={() => void submit("cancel")}>Cancel</button>
        <button disabled={pending} onClick={() => void submit("confirm")}>Save local draft</button>
      </> : <button disabled={pending} onClick={() => void submit("preview")}>Review local draft</button>}
    </div>}
  </div>;
}

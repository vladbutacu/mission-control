import type { AssistantSimulation, Deferral, Proposal } from "../../../shared/assistant-simulation.ts";
import { current } from "./catalog.js";

type Snapshot = AssistantSimulation | null;
type Revision = Pick<Proposal, "id" | "revision">;

export function sameRevision(a: Revision, b: Revision): boolean {
  return a.id === b.id && a.revision === b.revision;
}

export async function checkedReply(topic: Revision, check: () => Promise<Snapshot>): Promise<boolean> {
  const latest = await check();
  return !!latest && sameRevision(topic, latest.proposal) &&
    !["deferred", "expired", "withdrawn"].includes(latest.proposal.state);
}

export function linkedAnswer(data: AssistantSimulation, topic: Revision | null, discussedWake: string | null): string {
  const { proposal, feedback } = data;
  if (topic && proposal.state === "withdrawn") return "Advice withdrawn";
  if (topic && proposal.state === "expired") return "This suggestion is closed.";
  if (topic && feedback?.wake && (!discussedWake || discussedWake !== feedback.wake.consumedAt)) {
    return "This suggestion was deferred.";
  }
  if (!topic || !sameRevision(topic, proposal)) return "This simulation can only discuss the open Inbox item.";
  return `${proposal.brief} Proposed for ${proposal.destination}. ${proposal.limit}`;
}

export function passedPreset(request: Pick<Deferral, "sessionId" | "wakeAt">, latest: Snapshot): boolean {
  return latest?.feedback?.sessionId === request.sessionId && latest.proposal.state === "pending" &&
    latest.simulatedNow !== undefined && latest.simulatedNow >= Date.parse(request.wakeAt);
}

export function simulationReader(load: (signal: AbortSignal) => Promise<Snapshot>) {
  let pending: Promise<Snapshot> | undefined;
  let controller: AbortController | undefined;
  let cancelled = false;
  return {
    async read(fresh = false): Promise<Snapshot> {
      if (fresh && pending) await pending;
      if (cancelled) return null;
      if (pending) return pending;
      const request = new AbortController();
      controller = request;
      const timeout = setTimeout(() => request.abort(), 15000);
      pending = load(request.signal)
        .then(data => current(data) ? data : null)
        .catch(() => null)
        .finally(() => {
          clearTimeout(timeout);
          pending = undefined;
          controller = undefined;
        });
      return pending;
    },
    cancel() { cancelled = true; controller?.abort(); }
  };
}

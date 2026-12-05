import type { RunEvent } from "@harness/core/runs/events.ts";

/**
 * Subscribe to a run's canonical event stream over SSE. Replays from `since`
 * (sequence offset) then streams live. Returns an unsubscribe function that
 * closes the EventSource.
 */
export function subscribeRunEventStream(
  runId: string,
  since: number,
  onEvent: (event: RunEvent) => void
): () => void {
  let latest = since;
  const source = new EventSource(`/api/runs/${runId}/events?since=${since}`);
  source.addEventListener("run-event", (event) => {
    try {
      const parsed = JSON.parse((event as MessageEvent).data) as RunEvent;
      if (!Number.isSafeInteger(parsed.seq) || parsed.seq <= latest) return;
      latest = parsed.seq;
      onEvent(parsed);
    } catch {
      /* ignore malformed event */
    }
  });
  return () => source.close();
}

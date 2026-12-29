import type { RunEvent } from "../runs/events.ts";
import { aggregateUsageEventStream } from "../runs/usage-aggregate.ts";
import { streamRunEvents } from "../runs/events.ts";

export async function collectExecutionEvidence(events: AsyncIterable<RunEvent>) {
  const evidence = { operatorInterventions: 0, verificationFailures: 0 };
  let costUsd: number | undefined;
  async function* counted() {
    let last = 0;
    for await (const event of events) {
      if (event.seq <= last) continue;
      last = event.seq;
      if (event.type === "operator_message") evidence.operatorInterventions++;
      if (event.type === "error" && /mechanical|verification|checks? failed|test(?:s|ing)? failed/i.test(event.text ?? "")) {
        evidence.verificationFailures++;
      }
      if (event.type === "usage" && typeof event.costUsd === "number" && Number.isFinite(event.costUsd) && event.costUsd >= 0) {
        costUsd = event.costUsd;
      }
      yield event;
    }
  }
  const usage = await aggregateUsageEventStream(counted());
  return { usage: costUsd === undefined ? usage : { ...usage, costUsd }, evidence };
}

export function readExecutionEvidence(root: string, id: string) {
  return collectExecutionEvidence(streamRunEvents(root, id));
}

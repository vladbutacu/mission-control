import type { Delivery } from "../../core/merge-request/delivery.ts";

export type TicketFollowupEvidence = {
  head: string;
  merged?: string;
  mergedAt?: string;
  checkedAt: string;
  delivery?: Delivery;
};

export type TicketFollowupMilestone = "merged" | "deployed" | "validated";

export type TicketFollowupDraft = {
  fingerprint: string;
  body: string;
  supportingEvents: string[];
  qualified: boolean;
};

export function draftTicketFollowup(input: {
  taskId: string;
  environment: string;
  milestone: TicketFollowupMilestone;
  evidence: readonly TicketFollowupEvidence[];
  configuredEnvironment?: string;
  configuredCheck?: string;
  customerRevision?: number | string;
}) {
  const rowsByDeployment = new Map<string, TicketFollowupEvidence>();
  for (const row of input.evidence) {
    const key = JSON.stringify([row.head, row.merged, row.mergedAt, row.delivery?.environment, row.delivery?.id, row.delivery?.replacementId]);
    const previous = rowsByDeployment.get(key);
    if (!previous || row.checkedAt > previous.checkedAt) rowsByDeployment.set(key, row);
  }
  const rows = [...rowsByDeployment.values()].sort((a, b) => a.checkedAt.localeCompare(b.checkedAt));
  const current = rows.at(-1);
  const delivery = rows.filter(row => row.delivery?.environment === input.environment).at(-1)?.delivery;
  const sameTarget = delivery?.environment === input.environment;
  const merged = !!current?.merged && !!current.mergedAt;
  const sameRevision = !!current?.merged && delivery?.revision === current.merged;
  const deployed = sameTarget && sameRevision && !!delivery?.deployedAt &&
    ["deployed", "validated", "validation failed"].includes(delivery.state);
  const expectedCheck = input.configuredCheck && delivery?.id
    ? [input.configuredCheck, input.environment, delivery.id].join(":") : undefined;
  const validated = sameTarget && sameRevision && delivery?.state === "validated" && !!delivery.validatedAt &&
    !!expectedCheck && delivery.check === expectedCheck;
  const replaced = sameTarget && delivery?.state === "replaced";
  const complete = input.milestone === "merged" ? merged : input.milestone === "deployed" ? deployed : validated;
  let body: string;
  if (replaced) {
    body = `The ${input.environment} deployment has been replaced. I’m checking the current release before confirming availability.`;
  } else if (complete && input.milestone === "merged") {
    body = "The change has merged. I’ll share another update when its deployment is verified.";
  } else if (complete && input.milestone === "deployed") {
    body = `The change was deployed to ${input.environment}.`;
  } else if (complete) {
    body = `The change was deployed to ${input.environment} and passed its configured validation check.`;
  } else if (input.milestone === "validated") {
    body = merged
      ? `The change has merged, but I don't have confirmed ${input.environment} validation yet. I’ll share an update when that is verified.`
      : `I don't have confirmed ${input.environment} validation yet. I’ll share an update when that is verified.`;
  } else if (input.milestone === "deployed" && merged) {
    body = `The change has merged. I don't have confirmed deployment to ${input.environment} yet, so I can't confirm it is available there.`;
  } else {
    body = "I don't have verified delivery evidence yet. Could you confirm which release you are checking?";
  }
  const supportingEvents = [
    ...(merged && current?.mergedAt ? [`Merged ${current.mergedAt} at ${current.merged}`] : []),
    ...(deployed && delivery?.deployedAt ? [`deployed ${delivery.revision ?? ""} at ${delivery.deployedAt}`] : []),
    ...(validated && delivery?.validatedAt ? [`validated ${delivery.check} at ${delivery.validatedAt}`] : []),
    ...(replaced && delivery?.replacementId ? [`Replaced by deployment ${delivery.replacementId}`] : []),
  ];
  const fingerprint = JSON.stringify([input.taskId, input.environment, input.configuredEnvironment ?? null, input.configuredCheck ?? null,
    input.milestone, input.customerRevision ?? null,
    current?.head, current?.merged, current?.mergedAt,
    rows.map(row => [row.head, row.merged, row.mergedAt, row.delivery?.id, row.delivery?.state, row.delivery?.replacementId])]);
  return { fingerprint, body, supportingEvents, qualified: !complete || replaced } satisfies TicketFollowupDraft;
}

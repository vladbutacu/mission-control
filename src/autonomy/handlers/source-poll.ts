import { listConnections } from "../../connectors/store.ts";
import { automationSources } from "../../connectors/automation-sources.ts";
import { assertPollSource, pollSelectedSource } from "../../connectors/selected-source-poll.ts";
import { POLL_INTERVAL, pollState, savePollState, type SourcePollStatus, type PollProgress } from "../../connectors/source-poll-state.ts";
import type { ConnectorVault } from "../../connectors/vault/index.ts";
import type { AutonomyRunResult } from "../job-types.ts";

export async function runSourcePoll(root: string, options: { vault?: ConnectorVault; fetchImpl?: typeof fetch } = {}): Promise<AutonomyRunResult> {
  const deadline = Date.now() + 45_000;
  const connections = (await listConnections(root)).filter(row =>
    row.status === "connected" && (row.providerId === "github" || row.providerId === "gitlab"));
  const work = (await Promise.all(connections.map(async connection =>
    (await automationSources(root, connection)).map(source => ({ connection, source, prior: undefined as Awaited<ReturnType<typeof pollState>> }))
  ))).flat();
  for (const row of work) row.prior = await pollState(root, row.source);
  work.sort((a, b) => (Date.parse(a.prior?.lastAttemptAt ?? "") || 0) - (Date.parse(b.prior?.lastAttemptAt ?? "") || 0));
  let completed = 0;
  let deferred = 0;
  for (const { connection, source, prior } of work) {
    if (source.paused) continue;
    const now = Date.now();
    if (now >= deadline || Date.parse(prior?.nextCheckAt ?? "") > now || Date.parse(prior?.retryAt ?? "") > now) {
      deferred++;
      continue;
    }
    const base = {
      source: source.source, revision: source.revision, lastAttemptAt: new Date(now).toISOString(),
      nextCheckAt: new Date(now + POLL_INTERVAL).toISOString(),
      ...(prior?.lastSuccessAt && { lastSuccessAt: prior.lastSuccessAt })
    };
    let status: SourcePollStatus;
    let processing: PollProgress | undefined = prior?.processing;
    let keepProcessing = true;
    try {
      await assertPollSource(root, connection, source);
      const result = await pollSelectedSource(root, connection, source, {
        ...options, deadline, ...(processing && { processing }),
        checkpoint: async progress => {
          await assertPollSource(root, connection, source);
          processing = progress;
          await savePollState(root, source, { ...base, state: "partial", processing });
        }
      });
      const retryAt = result.retryAfter ? new Date(result.retryAfter).toISOString() : undefined;
      if (result.complete && !retryAt) {
        status = { ...base, state: "waiting", lastSuccessAt: new Date().toISOString() };
        keepProcessing = false;
        completed++;
      } else {
        const failed = !!retryAt || !!("processingFailed" in result && result.processingFailed);
        status = { ...base, state: failed ? "failed" : "partial",
          message: retryAt ? "Provider rate limit reached. Retry is deferred." :
            failed ? "Some planning requests could not be verified. Retry on the next check." : "Scan incomplete. The next check will resume.",
          ...(retryAt && { retryAt }) };
        if ("processingFailed" in result) keepProcessing = false;
        deferred++;
      }
    } catch {
      status = { ...base, state: "failed", message: "Could not verify this source. Retry on the next check." };
      deferred++;
    }
    try {
      await assertPollSource(root, connection, source);
      await savePollState(root, source, { ...status, ...(keepProcessing && processing && { processing }) });
    } catch {
      // A revoked or changed enrollment must not receive results from an older poll.
    }
  }
  return { jobId: "source-issue-poll", status: deferred ? "blocked" : "completed", proposalsCreated: 0,
    summary: `Selected source checks completed: ${completed}. Deferred or incomplete: ${deferred}.` };
}

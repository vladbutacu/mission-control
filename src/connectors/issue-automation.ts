import type { ConnectorConnection, CreateTaskInput, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import type { ConnectorVault } from "./vault/index.ts";
import { getConnectorAccessToken } from "./connections.ts";
import { automationSources, enrolledFor, type AutomationSource } from "./automation-sources.ts";
import { gitlabSignal } from "./gitlab-automation.ts";
import { clickupSignal } from "./clickup-automation.ts";
import { githubSignal } from "./github-automation.ts";
import { issueKey, activeLink } from "./issue-links.ts";
import { startDiscoveredIssue } from "./issue-discovery.ts";
import { verifyScope } from "./discovery-coverage.ts";

const file = "data/state/automation-reasons.json";
type Reasons = Record<string, string>;

export function automationReasons(root: string) {
  return readJsonFile<Reasons>(root, file, {});
}

function retiredTime(task?: HarnessTask) {
  if (!task) return;
  return Date.parse(task.upstream?.closedAt ?? task.completedAt ?? "");
}

async function currentSignal(root: string, fetchImpl: typeof fetch, issue: UpstreamIssue, source: AutomationSource, token: string, retired?: HarnessTask) {
  if (issue.provider === "clickup") return clickupSignal(issue, source, token, retiredTime(retired), fetchImpl);
  if (issue.provider === "gitlab") return gitlabSignal(issue, source, token, retiredTime(retired), root, fetchImpl);
  if (issue.provider === "github") return githubSignal(issue, source, token, retiredTime(retired), root, fetchImpl);
}

export async function processDiscoveredAutomation(root: string, connection: ConnectorConnection, inputs: CreateTaskInput[],
  options: { vault?: ConnectorVault | undefined; fetchImpl?: typeof fetch; expectedRevision?: string; deadline?: number }) {
  if (connection.lastError || !connection.identity) return;
  const sources = await automationSources(root, connection);
  if (options.expectedRevision && !sources.some(row => row.revision === options.expectedRevision)) throw Error("Enrollment changed.");
  if (!sources.length) return;
  const token = await getConnectorAccessToken(connection.id, { root, ...(options.vault && {vault:options.vault}) });
  if (!token) throw Error("Reconnect this account before checking planning requests.");
  const tasks = await readStoredTasks(root);
  const changes: Reasons = {};
  let failed = false;
  for (const { upstream } of inputs) {
    if (options.deadline && Date.now() >= options.deadline) throw Error("Planning checks timed out.");
    if (!upstream || upstream.provider !== connection.providerId || upstream.connectionId !== connection.id) continue;
    const names = upstream.provider === "clickup" ? upstream.listIds ?? [upstream.listId] : [upstream.project?.toLowerCase()];
    const eligible = sources.filter(row => (!options.expectedRevision || options.expectedRevision === row.revision) &&
      names.some(name => name && enrolledFor(row, connection, name)));
    if (!eligible.length) continue;
    const key = issueKey(upstream);
    const linked = tasks.filter(task => task.upstream && issueKey(task.upstream) === key);
    if (linked.some(activeLink)) continue;
    try {
      let match;
      for (const candidate of eligible) {
        const signal = await currentSignal(root, options.fetchImpl ?? fetch, upstream, candidate, token, linked[0]);
        if (signal) {
          match = { source: candidate, signal };
          break;
        }
      }
      if (!match) {
        changes[key] = "No eligible MC request";
        continue;
      }
      const { source, signal } = match;
      const automatic = async (retired?: HarnessTask) => {
        const confirmed = await currentSignal(root, options.fetchImpl ?? fetch, upstream, source, token, retired);
        if (!confirmed || signal.id !== confirmed.id || signal.kind !== confirmed.kind || signal.author !== confirmed.author || signal.text !== confirmed.text) {
          throw Error("Planning request changed.");
        }
        await verifyScope(root, connection);
        const live = await automationSources(root, connection);
        if (!live.some(row => row.revision === source.revision)) throw Error("Enrollment changed.");
      };
      try {
        await startDiscoveredIssue(root, connection.id, key, { ...(options.vault && {vault:options.vault}), fetchImpl: options.fetchImpl ?? fetch, automatic,
          ...(signal.kind === "@mc comment" && { triggerCommentId: signal.id, ...(signal.text && { triggerText: signal.text }) }) });
        changes[key] = signal.kind + " · Planning requested";
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        const expected = /assign|project|blocker|dependency cycle|changed/i.test(reason);
        if (!expected) failed = true;
        changes[key] = signal.kind + " · " + (expected ? reason : "Could not verify readiness. Retry sync.");
      }
    } catch {
      changes[key] = "Could not verify planning requests. Retry sync.";
      failed = true;
    }
  }
  await verifyScope(root, connection);
  await updateJsonFile<Reasons>(root, file, {}, prior => ({ ...prior, ...changes }));
  if (failed) throw Error("Some planning requests could not be verified. Retry sync.");
}

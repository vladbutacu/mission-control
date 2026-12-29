import { automationSources, enrolledFor, type AutomationSource } from "./automation-sources.ts";
import { getConnectorAccessToken } from "./connections.ts";
import { githubSignal } from "./github-automation.ts";
import { gitlabSignal } from "./gitlab-automation.ts";
import { clickupSignal } from "./clickup-automation.ts";
import { isDeepStrictEqual } from "node:util";
import { withFileLock } from "../core/infra/fs.ts";
import { resolveGitTopLevel, withProjectRegistryLock } from "../core/projects/registry.ts";
import type { ConnectorConnection, UpstreamIssue } from "../core/types.ts";
import { cachedDiscovery, discoveryCachePath } from "./discovery-coverage.ts";
import { issueIdentity, issueKey } from "./issue-links.ts";
import { projectBacklogSnapshot } from "./project-backlog.ts";
import { conflictingAccount, fingerprint, issueSourceRevision } from "./source-placement.ts";
import { saveConnection } from "./store.ts";

type Choice = { connectionId: string; key: string; projectId: string | null; action: string; revision?: string };
type Input = { upstream: UpstreamIssue };

async function inspect(root: string, choice: Choice) {
  const snapshot = await projectBacklogSnapshot(root);
  const row = snapshot.rows.find(r => r.connectionId === choice.connectionId && r.startKey === choice.key);
  const connection = snapshot.connectionSnapshot.connections.find(c => c.id === choice.connectionId && c.status === "connected");
  if (!row || !connection || row.taskId || row.ambiguousLink) throw Error("This issue has already started or is unavailable.");
  if (row.stale) throw Error("Sync this source before changing its assignment.");
  const cache = await cachedDiscovery<Input>(root, connection, "issues");
  const input = cache?.inputs.find(item => issueKey(item.upstream) === choice.key);
  if (!input) throw Error("Issue source changed. Refresh the backlog.");
  const project = choice.projectId === null ? snapshot.projects.find(p => p.id === row.defaultProjectId)
    : snapshot.projects.find(p => p.id === choice.projectId);
  if (choice.projectId !== null && (!project || project.status !== "active" ||
    resolveGitTopLevel(project.repoPath) !== project.repoPath ||
    conflictingAccount(snapshot.connectionSnapshot.connections, connection, project.id))) {
    throw Error("Choose an active project with an available checkout and matching account access.");
  }
  const source = issueSourceRevision(connection, input.upstream);
  const id = issueIdentity(input.upstream);
  const names = input.upstream.provider === "clickup" ? input.upstream.listIds ?? [input.upstream.listId]
    : [input.upstream.project?.toLowerCase()];
  const sources = connection.lastError ? [] : (await automationSources(root, connection)).filter(candidate =>
    names.some(name => name && enrolledFor(candidate, connection, name)));
  const revision = fingerprint([id, source, connection, project, sources, snapshot.connectionSnapshot.sourceDecisions.overrides?.[id],
    row.taskId, row.ambiguousLink, row.labels, row.description, row.readiness]);
  return { snapshot, connection, project, source, id, revision, sources, issue: input.upstream };
}

// Cached reasons cannot establish whether the author or source is still trusted.
async function verifiedRequest(root: string, connection: ConnectorConnection, issue: UpstreamIssue, sources: AutomationSource[]) {
  if (!sources.length) return;
  const token = await getConnectorAccessToken(connection.id, { root });
  if (!token) throw Error("Reconnect this account to verify automatic requests.");
  for (const source of sources) {
    const signal = issue.provider === "github" ? await githubSignal(issue, source, token)
      : issue.provider === "gitlab" ? await gitlabSignal(issue, source, token)
        : await clickupSignal(issue, source, token);
    if (signal) return signal;
  }
}


export async function decideIssueAssignment(root: string, choice: Choice) {
  if (!choice || typeof choice.connectionId !== "string" || typeof choice.key !== "string" ||
    !(choice.projectId === null || typeof choice.projectId === "string") ||
    !["preview", "confirm"].includes(choice.action)) throw Error("Invalid issue assignment.");
  const prepared = await inspect(root, choice);
  const signal = await verifiedRequest(root, prepared.connection, prepared.issue, prepared.sources);
  const revision = fingerprint([prepared.revision, signal]);
  if (choice.action === "preview") {
    const { project } = prepared;
    return { name: project?.name ?? "Unassigned", repoPath: project?.repoPath ?? "", revision, signal: signal?.kind };
  }
  if (revision !== choice.revision) throw Error("Issue assignment changed. Review the destination again.");
  return withFileLock(root, "data/state/issue-pickup", () => withProjectRegistryLock(root, () =>
    withFileLock(root, discoveryCachePath(choice.connectionId, "issues"), async () => {
      const current = await inspect(root, choice);
      if (current.revision !== prepared.revision) {
        throw Error("Issue assignment changed. Review the destination again.");
      }
      await saveConnection(root, (entries, file) => {
        const entry = entries.find(c => c.id === choice.connectionId);
        if (!entry || !isDeepStrictEqual({ ...entry, credentialId: undefined }, { ...current.connection, credentialId: undefined }) ||
          !isDeepStrictEqual(file.sourceDecisions ?? {}, current.snapshot.connectionSnapshot.sourceDecisions)) {
          throw Error("Source changed. Refresh the backlog.");
        }
        const decisions = file.sourceDecisions ??= {};
        const overrides = decisions.overrides ??= {};
        if (choice.projectId === null) delete overrides[current.id];
        else overrides[current.id] = { projectId: choice.projectId, source: current.source };
        return entry;
      }, "connector_configured", "success", "operator");
      return { projectId: choice.projectId };
    })));
}

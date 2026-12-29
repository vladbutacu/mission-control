import type { ConnectorConnection, CreateTaskInput, UpstreamIssue } from "../core/types.ts";
import type { ConnectorVault } from "./vault/index.ts";
import { automationSources, enrolledFor, type AutomationSource } from "./automation-sources.ts";
import { getConnectorAccessToken } from "./connections.ts";
import { publishSelectedDiscovery, scanDiscovery, selectedDiscovery, verifyScope } from "./discovery-coverage.ts";
import { enrichIssueDependencies } from "./issue-enrichment.ts";
import { issueKey } from "./issue-links.ts";
import { processDiscoveredAutomation } from "./issue-automation.ts";
import { importGithubIssues } from "./providers/github.ts";
import { importGitlabIssues } from "./providers/gitlab.ts";
import type { PollProgress } from "./source-poll-state.ts";
import { readStoredSettings } from "../core/settings.ts";

type LinkedInput = CreateTaskInput & { upstream: UpstreamIssue };

export async function assertPollSource(root: string, connection: ConnectorConnection, source: AutomationSource) {
  await verifyScope(root, connection);
  const current = (await automationSources(root, connection)).find(row => row.revision === source.revision);
  if (!current || !enrolledFor(current, connection, source.source) || connection.lastError) {
    throw Error("Source enrollment changed.");
  }
}

export async function pollSelectedSource(root: string, connection: ConnectorConnection, source: AutomationSource,
  options: { vault?: ConnectorVault; fetchImpl?: typeof fetch; deadline?: number;
    processing?: PollProgress; checkpoint?: (progress: PollProgress) => Promise<void> } = {}
): Promise<{ complete: boolean; retryAfter?: number; processingFailed?: boolean }> {
  const assertCurrent = () => assertPollSource(root, connection, source);
  await assertCurrent();
  const token = await getConnectorAccessToken(connection.id, { root, ...options });
  if (!token) throw Error("Reconnect this account.");
  const settings = await readStoredSettings(root);
  const prior = await selectedDiscovery<LinkedInput>(connection, source.source, source.revision, root);
  const continuation = prior?.coverage?.nextPage ? prior.coverage.continuation ?? undefined : undefined;
  let retryAfter: number | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const remaining = options.deadline ? Math.max(1, options.deadline - Date.now()) : 15_000;
    const timeout = AbortSignal.timeout(remaining);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const response = await (options.fetchImpl ?? fetch)(input, { ...init, signal });
    if (response.status === 429 || response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
      const seconds = Number(response.headers.get("retry-after"));
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      retryAfter = Math.max(retryAfter ?? 0, Date.now() + (seconds > 0 ? seconds * 1000 : 300_000), reset || 0);
    }
    return response;
  };
  const scanned = options.processing && prior?.checkedAt === options.processing.scan && prior.coverage?.complete
    ? prior
    : await scanDiscovery<LinkedInput>(root, connection, "issues", continuation, row => issueKey(row.upstream),
    async scan => {
      const common = { ...scan, token, projectsRoot: settings.projectsRoot, fetchImpl };
      const rows = connection.providerId === "github"
        ? await importGithubIssues({ ...common, selectedRepository: source.source })
        : connection.providerId === "gitlab"
          ? await importGitlabIssues({ ...common, selectedProject: source.source })
          : [];
      const linked = rows.flatMap(row => row.upstream && row.upstream.project?.toLowerCase() === source.source
        ? [{ ...row, upstream: { ...row.upstream, connectionId: connection.id } }] : []);
      if (linked.length !== rows.length) throw Error("Provider returned an unexpected source.");
      return enrichIssueDependencies(linked, [], token, false, [], fetchImpl);
    }, { source: source.source, revision: source.revision, assertCurrent });
  if (!scanned.coverage?.complete || retryAfter) return { complete: false, ...(retryAfter && { retryAfter }) };
  if (!options.processing || options.processing.scan !== scanned.checkedAt) await publishSelectedDiscovery(root, connection, scanned.inputs, row => issueKey(row.upstream),
    row => row.upstream.provider === connection.providerId && row.upstream.project?.toLowerCase() === source.source, assertCurrent, scanned.checkedAt);
  let progress: PollProgress = options.processing?.scan === scanned.checkedAt
    ? options.processing : { scan: scanned.checkedAt, offset: 0, failures: 0 };
  await options.checkpoint?.(progress);
  for (; progress.offset < scanned.inputs.length;) {
    if (options.deadline && Date.now() >= options.deadline - 1000) return { complete: false };
    await assertCurrent();
    let failures = progress.failures;
    try {
      await processDiscoveredAutomation(root, connection, [scanned.inputs[progress.offset]!], {
        vault: options.vault, fetchImpl, expectedRevision: source.revision, ...(options.deadline && { deadline: options.deadline })
      });
    } catch {
      if (retryAfter) return { complete: false, retryAfter };
      failures++;
    }
    if (retryAfter) return { complete: false, retryAfter };
    progress = { ...progress, offset: progress.offset + 1, failures };
    await options.checkpoint?.(progress);
  }
  if (progress.failures) return { complete: false, processingFailed: true };
  return { complete: true, ...(retryAfter && { retryAfter }) };
}

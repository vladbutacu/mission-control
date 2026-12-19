import { getConnectorAccessToken } from "../../connectors/connections.ts";
import { resolveProjectEnrollment, type ForgeTask } from "../../connectors/project-enrollment.ts";
import type { ConnectorVault } from "../../connectors/vault/types.ts";
import { parseRemoteRepoRef, readOriginRemote } from "../../connectors/repo-bind.ts";
import { createGithubMergeRequestProvider } from "./github.ts";
import { createGitlabMergeRequestProvider } from "./gitlab.ts";
import type { MergeRequestProvider, MergeRequestProviderId, RemoteRepoIdentity } from "./types.ts";

type FetchLike = typeof fetch;

export function hostToProviderId(host: RemoteRepoIdentity["host"]): MergeRequestProviderId {
  return host === "github.com" ? "github" : "gitlab";
}

export async function resolveRemoteRepo(repoPath: string): Promise<RemoteRepoIdentity | null> {
  const remote = await readOriginRemote(repoPath);
  if (!remote) return null;
  const ref = parseRemoteRepoRef(remote);
  if (!ref) return null;
  return { host: ref.host, slug: ref.slug };
}

export function createMergeRequestProvider(
  providerId: MergeRequestProviderId,
  fetchImpl: FetchLike = fetch
): MergeRequestProvider {
  if (providerId === "github") return createGithubMergeRequestProvider(fetchImpl);
  return createGitlabMergeRequestProvider(fetchImpl);
}

export interface ForgeAccess {
  task?: ForgeTask;
  vault?: ConnectorVault;
  fetchImpl?: FetchLike;
}

export async function resolveMergeRequestAuth(
  root: string,
  providerId: MergeRequestProviderId,
  repo: RemoteRepoIdentity,
  options: ForgeAccess
) {
  const resolve = () => resolveProjectEnrollment(root, providerId, repo, options.task);
  const owner = await resolve();
  const access = (id: string) => getConnectorAccessToken(id, {
    root,
    ...(options.vault ? { vault: options.vault } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
  });
  const token = owner && await access(owner.id);
  if (!owner || !token) {
    const label = providerId === "github" ? "GitHub" : "GitLab";
    throw new Error(
      `Connect ${label} in Settings → Connectors with a token that can create merge requests.`
    );
  }

  // A provider can perform a lookup and then a write. Never switch accounts between them.
  const fetchImpl: FetchLike = async (input, init) => {
    if (init?.method && init.method !== "GET" && await access(owner.id) !== token) {
      throw new Error("Forge enrollment changed during the request.");
    }
    const current = await resolve();
    if (current?.id !== owner.id || current.identity?.generation !== owner.identity?.generation) {
      throw new Error("Forge enrollment changed during the request.");
    }
    return (options.fetchImpl ?? fetch)(input, init);
  };
  return { token, fetchImpl };
}

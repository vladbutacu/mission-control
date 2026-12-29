import { getProject } from "../projects/registry.ts";
import { readDelivery, type Delivery } from "./delivery.ts";
import { createHash, randomUUID } from "node:crypto";
import { readJsonFile, updateJsonFile } from "../infra/fs.ts";
import { readChecks, summarizeReview, type Checks } from "./evidence.ts";
import { createMergeRequestProvider, hostToProviderId, resolveMergeRequestAuth, type ForgeAccess } from "./resolve.ts";
import { parseMergeRequestUrl } from "./status.ts";
import { recordedVerification } from "../review/trusted-verification.ts";
import type { HarnessTask } from "../types.ts";

export interface RevisionEvidence extends ReturnType<typeof summarizeReview> {
  repository: string;
  url: string;
  target?: string;
  head: string;
  merged?: string;
  mergedAt?: string;
  delivery?: Delivery;
  checkedAt: string;
  trusted: Awaited<ReturnType<typeof recordedVerification>>;
  ci: Checks;
}
export interface EvidenceHistory {
  history: RevisionEvidence[];
  error?: string;
}
interface Store extends EvidenceHistory { request: string }
const pending = new Map<string, Promise<EvidenceHistory>>();

function path(id: string, url: string) {
  return "data/state/revision-evidence/" + createHash("sha256").update(JSON.stringify([id, url])).digest("hex") + ".json";
}

export async function savedEvidence(root: string, id: string, url: string): Promise<EvidenceHistory> {
  const { history, error } = await readJsonFile<EvidenceHistory>(root, path(id,url), { history: [] });
  return { history, ...(error && { error }) };
}

export async function refreshEvidence(root: string, id: string, url: string, revision: string | null,
  load: () => Promise<RevisionEvidence>): Promise<EvidenceHistory> {
  const file = path(id, url);
  const key = JSON.stringify([root, file, revision]);
  const active = pending.get(key);
  if (active) return active;
  const request = randomUUID();
  const run = async () => {
    await updateJsonFile<Store>(root, file, { history: [], request }, current => ({ ...current, request }));
    let entry: RevisionEvidence | undefined;
    let error = "";
    try {
      entry = await load();
    } catch (cause) {
      error = /429|rate limit/i.test(String(cause)) ? "Rate limited. Retry later." :
        "Refresh failed. Check the connected account and repository read access.";
    }
    const result = await updateJsonFile<Store>(root, file, { history: [], request }, current => {
      if (request !== current.request) return current;
      if (!entry) return { ...current, error };
      const previous = current.history[0];
      const duplicate = previous && JSON.stringify({ ...previous, checkedAt: entry.checkedAt }) === JSON.stringify(entry);
      return { request, history: [entry, ...current.history.slice(duplicate ? 1 : 0, 49)] };
    });
    return { history: result.history, ...(result.error && { error: result.error }) };
  };
  const promise = run().finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
}

export async function observeRevision(root: string, task: HarnessTask, options: ForgeAccess) {
  const link = task.mergeRequest;
  const repo = link && parseMergeRequestUrl(link.url);
  if (!link || !repo || hostToProviderId(repo.host) !== link.provider) throw Error("Invalid repository.");
  const access = await resolveMergeRequestAuth(root, link.provider, repo, { ...options, task });
  const provider = createMergeRequestProvider(link.provider, access.fetchImpl);
  const read = () => provider.getReviewSnapshot({ repo, number: link.number, includeUnattestedApprovals: true }, access.token);
  const snapshot = await read();
  const head = snapshot.headRevision;
  if (!head || snapshot.url !== link.url || snapshot.number !== link.number) throw Error("Revision unavailable.");
  const ci = await readChecks(repo, snapshot, access.token, access.fetchImpl);
  const latest = await read();
  if (latest.headRevision !== head || latest.url !== link.url) throw Error("Head changed.");
  const merged = latest.mergeRevision;
  const target = merged && task.projectId ? (await getProject(root, task.projectId))?.delivery : undefined;
  const delivery = target && merged && /^[a-f0-9]{40,64}$/i.test(merged)
    ? await readDelivery(repo, merged, target, access.token, access.fetchImpl) : undefined;
  const trusted = await recordedVerification(root, task.projectId, head, task.validatedAuthorRevision?.verificationEvidence);
  return {
    repository: repo.host + "/" + repo.slug, url: link.url, head, checkedAt: latest.checkedAt,
    ...(latest.targetBranch && { target: latest.targetBranch }),
    ...(latest.mergeRevision && { merged: latest.mergeRevision }),
    ...(latest.mergedAt && { mergedAt: latest.mergedAt }),
    ...(delivery && { delivery }),
    ...summarizeReview(task, latest), trusted, ci
  };
}

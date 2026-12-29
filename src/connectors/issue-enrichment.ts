import type { CreateTaskInput, UpstreamIssue } from "../core/types.ts";
import { issueKey } from "./issue-links.ts";
import { readIssueDependencies } from "./issue-dependencies.ts";

let active = 0;
const waiters: Array<() => void> = [];
async function boundedRead(issue: UpstreamIssue, token: string, signal: AbortSignal, allowedLists: string[], fetchImpl: typeof fetch) {
  if (active >= 4) await new Promise<void>(resolve => waiters.push(resolve));
  else active++;
  try {
    if (signal.aborted) return { complete: false, blockers: [], blocking: [] };
    return await readIssueDependencies(issue, token, fetchImpl, signal, allowedLists);
  } finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}

// Dependency state can change independently of the issue revision, so reuse is time limited.
export async function enrichIssueDependencies<T extends CreateTaskInput & { upstream: UpstreamIssue }>(
  inputs: T[], previous: CreateTaskInput[], token: string, refresh = false, allowedLists: string[] = [], fetchImpl: typeof fetch = fetch
): Promise<T[]> {
  const prior = new Map(previous.flatMap(input => input.upstream ? [[issueKey(input.upstream), input.upstream] as const] : []));
  const result = [...inputs];
  const signal = AbortSignal.timeout(12000);
  let index = 0;
  async function worker() {
    while (index < inputs.length) {
      const current = index++;
      const input = inputs[current]!;
      const issue = input.upstream;
      if (!issue) continue;
      const old = prior.get(issueKey(issue));
      const checked = old?.dependencies?.checkedAt;
      if (!refresh && issue.updatedAt && old?.updatedAt === issue.updatedAt &&
          old.dependencies?.complete && checked && Date.now() - Date.parse(checked) < 60_000) {
        result[current] = { ...input, upstream: { ...issue, dependencies: old.dependencies } };
        continue;
      }
      const dependencies = await boundedRead(issue, token, signal, allowedLists, fetchImpl);
      result[current] = { ...input, upstream: { ...issue, dependencies: { ...dependencies, checkedAt: new Date().toISOString() } } };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, inputs.length) }, worker));
  return result;
}

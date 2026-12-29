export interface IssueRelation {
  id: string;
  state: "open" | "closed" | "inaccessible";
  url?: string;
  title?: string;
}

export interface IssueDependencies {
  complete: boolean;
  blockers: IssueRelation[];
  blocking: IssueRelation[];
  cycle?: boolean;
  checkedAt?: string;
}

interface ReadinessIssue {
  url?: string;
  id: string;
  labels?: string[];
  priority?: string;
  description?: string;
  dependencies?: IssueDependencies;
}

export function integrationNotes(description = ""): string[] {
  const section = description.match(/^#{1,6}\s+Integrate after\s*\r?\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im)?.[1];
  return section?.split(/\r?\n/).map(line => line.trim()).filter(line => /^[-*]\s/.test(line)) ?? [];
}

function priorityRank(issue: ReadinessIssue): number | undefined {
  const priorities = [...new Set([...(issue.labels ?? []), ...(issue.priority ? [issue.priority] : [])]
    .map(label => label.trim().toUpperCase()).filter(label => /^P[0-3]$/.test(label)))];
  return priorities.length === 1 ? Number(priorities[0]![1]) : undefined;
}

export function backlogReadiness(issue: ReadinessIssue) {
  const dependencies = issue.dependencies;
  const blockers = dependencies?.blockers ?? [];
  const cycle = !!dependencies?.cycle || blockers.some(blocker => blocker.id === issue.id && blocker.state === "open" &&
    (!issue.url || !blocker.url || issue.url.toLowerCase() === blocker.url.toLowerCase()));
  const readiness = cycle || blockers.some(blocker => blocker.state === "open") ? "blocked" as const
    : !dependencies?.complete || blockers.some(blocker => blocker.state === "inaccessible") ? "unverified" as const
    : "ready" as const;
  return { readiness, blockers, cycle, priorityRank: priorityRank(issue),
    directDependents: dependencies?.blocking.filter(item => item.state === "open").length ?? 0,
    integrationNotes: integrationNotes(issue.description) };
}

type OrderedRow = ReturnType<typeof backlogReadiness>;
export function orderBacklog<T extends OrderedRow>(rows: T[]): T[] {
  const rank = { ready: 0, blocked: 1, unverified: 2 };
  return [...rows].sort((a, b) => rank[a.readiness] - rank[b.readiness] ||
    (a.readiness === "ready" && b.readiness === "ready"
      ? (a.priorityRank ?? 99) - (b.priorityRank ?? 99) || b.directDependents - a.directDependents : 0));
}

export function markDependencyCycles<T extends { upstream: { url: string; dependencies?: IssueDependencies } }>(inputs: T[]): T[] {
  const byUrl = new Map(inputs.map(input => [input.upstream.url.toLowerCase(), input]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const cycles = new Set<string>();
  function visit(url: string) {
    if (visiting.has(url)) {
      for (const member of stack.slice(stack.indexOf(url))) cycles.add(member);
      return;
    }
    if (visited.has(url)) return;
    visited.add(url);
    visiting.add(url);
    stack.push(url);
    for (const blocker of byUrl.get(url)?.upstream.dependencies?.blockers ?? []) {
      if (blocker.state === "open" && blocker.url) visit(blocker.url.toLowerCase());
    }
    stack.pop();
    visiting.delete(url);
  }
  for (const url of byUrl.keys()) visit(url);
  return inputs.map(input => cycles.has(input.upstream.url.toLowerCase()) && input.upstream.dependencies
    ? { ...input, upstream: { ...input.upstream, dependencies: { ...input.upstream.dependencies, cycle: true } } } : input);
}

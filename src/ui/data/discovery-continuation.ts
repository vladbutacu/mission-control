import type { DiscoveryCoverage } from "../../shared/connector-coverage.ts";

export async function continueDiscovery<T extends { coverage: DiscoveryCoverage | null }>(
  load: (cursor?: string | null) => Promise<T>, onPage: (page: T) => void,
  isCurrent: () => boolean, cursor?: string | null
): Promise<T | null> {
  const seen = new Set<string>();
  let previous: number[] | undefined;
  while (true) {
    const page = await load(cursor);
    if (!isCurrent()) return null;
    onPage(page);
    const coverage = page.coverage;
    if (!coverage || coverage.complete || coverage.reason !== "limit" || !coverage.continuation) return page;
    const position = coverage.position
      ? [coverage.position.resourcePage, coverage.position.resourceIndex, coverage.position.issuePage]
      : [coverage.nextPage ?? 0, 0, 0];
    const advances = !previous || position.some((value, index) =>
      value > previous![index]! && position.slice(0, index).every((part, i) => part === previous![i]));
    if (seen.has(coverage.continuation) || !advances) {
      throw new Error("Sync stopped because the provider did not advance. Retry to check again.");
    }
    seen.add(coverage.continuation);
    previous = position;
    cursor = coverage.continuation;
  }
}

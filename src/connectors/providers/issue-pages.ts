import { createHash } from "node:crypto";
import { listResourcePages, type IssuePosition, type PageProgress, type ResourceBoundary, type ResourceCoverage, type ResourcePageOptions } from "./resource-pages.ts";

function fingerprint(keys: readonly string[]) {
  return createHash("sha256").update(JSON.stringify(keys)).digest("hex");
}

interface IssuePageSource<R, I> {
  resources: (options: ResourcePageOptions) => Promise<R[]>;
  resourceKey: (resource: R) => string;
  selected: (resource: R) => boolean;
  request: (resource: R, page: number, signal: AbortSignal) => Promise<Response>;
  issueKey: (issue: I) => string;
  include: (issue: I) => boolean;
}

// One resource page and a bounded number of issue pages per slice.
export async function scanIssuePages<R, I>(
  options: ResourcePageOptions, source: IssuePageSource<R, I>
): Promise<{ resource: R; issue: I }[]> {
  const deadline = performance.now() + Math.min(options.timeoutMs ?? 15_000, 15_000);
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const startPage = options.startPage ?? 1;
  let resourceReport: ResourceCoverage | undefined;
  let resourceProgress: PageProgress | undefined;
  let resourceKeys = [...options.previousKeys ?? []];
  const resources = await source.resources({
    startPage, maxPages: 1, timeoutMs: remaining(),
    ...(options.previousPage && { previousPage: options.previousPage }),
    ...(options.previousKeys && { previousKeys: options.previousKeys }),
    onPageProgress: value => { resourceProgress = value; },
    onResourceKeys: value => { resourceKeys = value; },
    onCoverage: value => { resourceReport = value; }
  });
  const result: { resource: R; issue: I }[] = [];
  const finish = (reason: ResourceCoverage["reason"], nextPage: number | null,
    position?: IssuePosition, acceptedResourcePage = false, restart = false) => {
    if (restart) result.length = 0;
    if (!options.onCoverage && reason !== "complete") throw new Error(`Incomplete issue discovery (${reason})`);
    options.onIssueProgress?.(position);
    let boundary: ResourceBoundary | undefined = restart ? undefined : options.resourceBoundary;
    if (acceptedResourcePage && nextPage) {
      boundary = { page: startPage, keysStart: options.previousKeys?.length ?? 0,
        ...(options.previousPage && { previousPage: options.previousPage }),
        fingerprint: fingerprint(resources.map(source.resourceKey)) };
    } else if (acceptedResourcePage) boundary = undefined;
    options.onResourceBoundary?.(boundary);
    if (acceptedResourcePage) {
      options.onResourceKeys?.(resourceKeys);
      if (resourceProgress) options.onPageProgress?.(resourceProgress);
    } else {
      options.onResourceKeys?.([...options.previousKeys ?? []]);
      if (options.previousPage) options.onPageProgress?.(options.previousPage);
    }
    options.onCoverage?.({
      complete: reason === "complete", startPage, pages: acceptedResourcePage ? 1 : 0,
      count: result.length, nextPage, reason, ...(restart && { restart: true })
    });
    return result;
  };
  if (!resourceReport) throw new Error("Missing resource coverage.");
  if (!resourceReport.complete && resourceReport.reason !== "limit") {
    return resourceReport.reason === "repeated" || resourceReport.restart ? finish("repeated", 1, undefined, false, true)
      : finish(resourceReport.reason, startPage, options.issuePosition);
  }
  if (options.resourceBoundary) {
    const boundary = options.resourceBoundary;
    let report: ResourceCoverage | undefined;
    const previous = await source.resources({
      startPage: boundary.page, maxPages: 1, timeoutMs: remaining(),
      ...(boundary.previousPage && { previousPage: boundary.previousPage }),
      previousKeys: (options.previousKeys ?? []).slice(0, boundary.keysStart),
      onCoverage: value => { report = value; }
    });
    if (!report || (report.reason !== "limit" && report.reason !== "complete")) {
      return report?.reason === "timeout" ? finish("timeout", startPage, options.issuePosition)
        : finish("repeated", 1, undefined, false, true);
    }
    if (fingerprint(previous.map(source.resourceKey)) !== boundary.fingerprint) {
      return finish("repeated", 1, undefined, false, true);
    }
  }
  const signature = fingerprint(resources.map(source.resourceKey));
  const saved = options.issuePosition;
  if (saved && (saved.resourcePage !== startPage || saved.resourceFingerprint !== signature ||
      saved.resourceIndex >= resources.length)) {
    // Offset pagination changed. Rebuild coverage from the beginning.
    return finish("repeated", 1, undefined, false, true);
  }
  let pages = 0;
  let requests = 0;
  const maxPages = Math.min(options.maxIssuePages ?? 20, 20);
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new RangeError("Invalid issue page budget.");
  for (let index = saved?.resourceIndex ?? 0; index < resources.length; index++) {
    const resource = resources[index]!;
    if (!source.selected(resource)) continue;
    let position: IssuePosition = saved && index === saved.resourceIndex ? { ...saved } : {
      resourcePage: startPage, resourceIndex: index, resourceFingerprint: signature,
      issuePage: 1, issueKeys: []
    };
    const read = async (page: number, prior?: PageProgress, keys: string[] = []) => {
      let report: ResourceCoverage | undefined;
      let progress: PageProgress | undefined;
      let nextKeys: string[] = keys;
      const batch = await listResourcePages<I>({
        startPage: page, maxPages: 1, timeoutMs: remaining(), ...(prior && { previousPage: prior }), previousKeys: keys,
        onCoverage: value => { report = value; },
        onPageProgress: value => { progress = value; },
        onResourceKeys: value => { nextKeys = value; }
      }, (p, signal) => source.request(resource, p, signal), issue => [source.issueKey(issue)]);
      return { batch, report: report!, progress, nextKeys };
    };
    while (true) {
      if (pages >= maxPages || requests >= 40 || performance.now() >= deadline) {
        return finish(performance.now() >= deadline ? "timeout" : "limit", startPage, position);
      }
      const page = await read(position.issuePage, position.issueProgress, position.issueKeys);
      pages++;
      requests++;
      if (page.report.reason !== "limit" && page.report.reason !== "complete") {
        return page.report.reason === "repeated" || page.report.restart
          ? finish("repeated", 1, undefined, false, true) : finish(page.report.reason, startPage, position);
      }
      // Check the preceding page after reading this one so offset shifts cannot skip rows.
      if (position.issuePage > 1 && position.lastPageFingerprint) {
        const previous = await read(position.issuePage - 1, position.previousPageProgress,
          position.issueKeys.slice(0, position.lastPageStart));
        requests++;
        if (previous.report.reason === "timeout") return finish("timeout", startPage, position);
        if ((previous.report.reason !== "limit" && previous.report.reason !== "complete") ||
            fingerprint(previous.nextKeys.slice(position.lastPageStart)) !== position.lastPageFingerprint ||
            previous.progress?.total !== position.issueProgress?.total ||
            previous.progress?.pages !== position.issueProgress?.pages) {
          return finish("repeated", 1, undefined, false, true);
        }
      }
      for (const issue of page.batch) if (source.include(issue)) result.push({ resource, issue });
      if (page.report.complete) break;
      const previousKeys = position.issueKeys.length;
      position = {
        ...position, issuePage: page.report.nextPage!, ...(page.progress && { issueProgress: page.progress }),
        ...(position.issueProgress && { previousPageProgress: position.issueProgress }), lastPageStart: previousKeys,
        issueKeys: page.nextKeys, lastPageFingerprint: fingerprint(page.nextKeys.slice(previousKeys))
      };
    }
  }
  return finish(resourceReport.complete ? "complete" : "limit", resourceReport.nextPage, undefined, true);
}

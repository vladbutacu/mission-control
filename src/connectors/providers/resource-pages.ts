export interface ResourceCoverage {
  complete: boolean;
  startPage: number;
  pages: number;
  count: number;
  nextPage: number | null;
  reason: "complete" | "limit" | "timeout" | "repeated" | "failure";
  restart?: boolean;
}

export interface PageProgress {
  received: number;
  total: number | null;
  pages: number | null;
  size: number | null;
  promised?: boolean;
}

export interface IssuePosition {
  resourcePage: number;
  resourceIndex: number;
  resourceFingerprint: string;
  issuePage: number;
  issueKeys: string[];
  issueProgress?: PageProgress;
  lastPageFingerprint?: string;
  previousPageProgress?: PageProgress;
  lastPageStart?: number;
}

export interface ResourceBoundary {
  page: number;
  keysStart: number;
  previousPage?: PageProgress;
  fingerprint: string;
}

export interface ResourcePageOptions {
  resourceBoundary?: ResourceBoundary;
  onResourceBoundary?: (boundary: ResourceBoundary | undefined) => void;
  issuePosition?: IssuePosition;
  maxIssuePages?: number;
  onIssueProgress?: (position: IssuePosition | undefined) => void;
  previousPage?: PageProgress;
  onPageProgress?: (progress: PageProgress) => void;
  previousKeys?: readonly string[];
  onResourceKeys?: (keys: string[]) => void;
  startPage?: number;
  maxPages?: number;
  timeoutMs?: number;
  onCoverage?: (coverage: ResourceCoverage) => void;
}

const maxPagesPerRun = 20;
const maxDurationMs = 15_000;

function bounded(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError("Invalid resource page budget or continuation");
  }
  return value;
}

class PaginationError extends Error {}

function consistentCount(raw: string | null, previous: number | null) {
  if (raw === null) return previous;
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || (previous !== null && previous !== count)) {
    throw new PaginationError("Invalid or changing pagination count");
  }
  return count;
}

function checkPage(headers: Headers, page: number, length: number, prior?: PageProgress) {
  // A missing explicitly advertised page cannot establish complete coverage.
  if (prior?.promised && length === 0) throw new Error("Missing promised page");
  const expected = page + 1;
  let pages = consistentCount(headers.get("x-total-pages"), prior?.pages ?? null);
  const total = consistentCount(headers.get("x-total"), prior?.total ?? null);
  const size = consistentCount(headers.get("x-per-page"), prior?.size ?? null);
  const next = headers.get("x-next-page");
  const targets = next ? [next] : [];
  for (const link of (headers.get("link") ?? "").split(/,\s*(?=<)/)) {
    if (!link) continue;
    const rel = /;\s*rel\s*=\s*(?:"([^"]+)"|([a-z0-9.-]+))\s*(?=;|$)/i.exec(link);
    if (!rel) throw new PaginationError("Malformed pagination relation");
    const relations = (rel[1] ?? rel[2] ?? "").toLowerCase().split(/\s+/);
    if (!relations.includes("next") && !relations.includes("last")) continue;
    const href = /^\s*<([^>]+)>/.exec(link)?.[1];
    if (!href) throw new PaginationError("Missing continuation target");
    const values = new URL(href, "https://provider.invalid").searchParams.getAll("page");
    if (values.length !== 1) throw new PaginationError("Missing or ambiguous continuation page");
    if (relations.includes("last")) pages = consistentCount(values[0]!, pages);
    if (relations.includes("next")) targets.push(...values);
  }
  if (targets.some(page => page !== String(expected))) throw new PaginationError("Unexpected continuation page");
  const current = headers.get("x-page");
  if (current !== null && current !== String(expected - 1)) throw new PaginationError("Unexpected current page");
  const promised = targets.length > 0;
  if (next === "" && promised) throw new PaginationError("Inconsistent next page");
  if (pages !== null && pages > 1 && length === 0) throw new PaginationError("Missing promised page");
  if (pages !== null && ((pages > page) !== promised ||
      (page > pages && !(pages === 0 && page === 1 && length === 0)))) {
    throw new PaginationError("Inconsistent page count");
  }
  const received = (prior?.received ?? 0) + length;
  if (total !== null && (received > total || (received < total) !== promised)) {
    throw new PaginationError("Inconsistent item count");
  }
  if (size !== null && (!size || size > 100 || length > size || (promised && length !== size) ||
      received - length !== (page - 1) * size)) throw new PaginationError("Inconsistent page size");
  const progress = { received, total, pages, size, ...(promised && { promised: true }) };
  const more = promised || (pages === null && total === null && length === (size ?? 100));
  return { progress, more };
}

async function readPage(
  page: number, request: (signal: AbortSignal) => Promise<Response>, remaining: number, prior?: PageProgress
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  try {
    const read = async () => {
      const response = await request(controller.signal);
      if (response.status !== 200 || response.headers.has("content-range")) {
        throw new Error(`Incomplete resource response (${response.status})`);
      }
      const batch: unknown = await response.json();
      if (!Array.isArray(batch) || batch.length > 100) throw new Error("Invalid resource page");
      return { batch, ...checkPage(response.headers, page, batch.length, prior) };
    };
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Coverage describes the requested slice. A resumed result still needs its earlier pages.
export async function listResourcePages<T>(
  options: ResourcePageOptions,
  request: (page: number, signal: AbortSignal) => Promise<Response>,
  keys: (item: T) => string[]
): Promise<T[]> {
  const startPage = bounded(options.startPage ?? 1, Number.MAX_SAFE_INTEGER - maxPagesPerRun);
  if (startPage > 1 && !options.onCoverage) throw new Error("Resuming requires a coverage callback");
  const maxPages = bounded(options.maxPages ?? maxPagesPerRun, maxPagesPerRun);
  const deadline = performance.now() + bounded(options.timeoutMs ?? maxDurationMs, maxDurationMs);
  const items: T[] = [];
  const seen = new Set(options.previousKeys);
  let page = startPage;
  let progress = options.previousPage;

  function finish(reason: ResourceCoverage["reason"], restart = false) {
    const complete = reason === "complete";
    if (!options.onCoverage && !complete) throw new Error(`Incomplete resource discovery at page ${page} (${reason})`);
    if (progress) options.onPageProgress?.(progress);
    options.onResourceKeys?.([...seen]);
    options.onCoverage?.({
      complete, startPage, pages: page - startPage, count: items.length, nextPage: complete ? null : page, reason, ...(restart && { restart: true })
    });
    return items;
  }

  while (page - startPage < maxPages) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return finish("timeout");
    let result;
    const pending = new Set<string>();
    let repeated = false;
    try {
      result = await readPage(page, signal => request(page, signal), Math.ceil(remaining), progress);
      for (const item of result.batch) {
        for (const key of keys(item)) {
          if (seen.has(key) || pending.has(key)) repeated = true;
          pending.add(key);
        }
      }
    } catch (error) {
      return finish(error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
        || performance.now() >= deadline ? "timeout" : "failure", error instanceof PaginationError);
    }
    if (performance.now() >= deadline) return finish("timeout");
    if (repeated) return finish("repeated");
    if (!result.batch.length && result.more) return finish("failure");
    for (const key of pending) seen.add(key);
    progress = result.progress;
    items.push(...result.batch);
    page++;
    if (!result.more) return finish("complete");
  }
  return finish("limit");
}

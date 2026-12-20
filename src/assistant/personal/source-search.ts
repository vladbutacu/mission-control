type Source = { account: string; collection?: string };

export function selectSources<T extends Source>(sources: T[], account: unknown, collection: unknown): T[] {
  return sources.filter(source => (account === undefined || source.account === account) &&
    (collection === undefined || source.collection === collection));
}

export async function readSources<T extends Source, R>(sources: T[], signal: AbortSignal,
  read: (source: T) => Promise<R>) {
  const completed = new Map<number, R>();
  const queue = sources.entries();
  async function worker() {
    for (const [index, source] of queue) {
      signal.throwIfAborted();
      try {
        completed.set(index, await read(source));
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, sources.length) }, worker));
  signal.throwIfAborted();
  const results: { source: T; value: R }[] = [];
  const unavailable: T[] = [];
  for (const [index, source] of sources.entries()) {
    if (completed.has(index)) results.push({ source, value: completed.get(index)! });
    else unavailable.push(source);
  }
  return { results, unavailable };
}

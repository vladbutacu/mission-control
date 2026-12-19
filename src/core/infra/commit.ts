import { AsyncLocalStorage } from "node:async_hooks";

type Guard = <T>(commit: () => Promise<T>) => Promise<T>;
const scope = new AsyncLocalStorage<{ guard: Guard; attempt: string }>();

export function withCommitScope<T>(guard: Guard, attempt: string, work: () => Promise<T>) {
  return scope.run({ guard, attempt }, work);
}

export function commitAttempt() {
  return scope.getStore()?.attempt;
}

export function guardedCommit<T>(commit: () => Promise<T>): Promise<T> {
  const guard = scope.getStore()?.guard;
  return guard ? guard(commit) : commit();
}

export function checkCommit() {
  return guardedCommit(async () => {});
}

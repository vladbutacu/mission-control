import type { StateScope } from "../../shared/state-scopes.ts";
export type { StateScope } from "../../shared/state-scopes.ts";

type StateChangeListener = (scopes: StateScope[]) => void;

const listeners = new Set<StateChangeListener>();

export function onStateChange(listener: StateChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitStateChange(scopes: StateScope[]): void {
  if (!scopes.length) return;
  for (const listener of listeners) {
    try {
      listener(scopes);
    } catch {
      /* listener errors must not break writers */
    }
  }
}

export function taskScopes(taskId: string): StateScope[] {
  return ["chrome", "tasks", `task:${taskId}`];
}

export function taskActivityScope(taskId: string): StateScope {
  return `task:${taskId}:activity`;
}

export function taskMessagesScope(taskId: string): StateScope {
  return `task:${taskId}:messages`;
}
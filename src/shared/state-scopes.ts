export const stateDomains = ["chrome", "tasks", "runs", "memory", "intake", "autonomy", "settings", "connectors"] as const;
export type StateDomain = (typeof stateDomains)[number];
export type StateScope = StateDomain | "all" | `task:${string}`;

export interface StatePage<T> {
  snapshot: string;
  part: number;
  data: Partial<T>;
  next: string | null;
}

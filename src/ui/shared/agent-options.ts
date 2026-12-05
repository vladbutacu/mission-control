export function missionControlFirst<T extends { id: string }>(agents: readonly T[]): readonly T[] {
  const index = agents.findIndex((agent) => agent.id === "mission-control");
  if (index <= 0) return agents;
  return [...agents.slice(index, index + 1), ...agents.slice(0, index), ...agents.slice(index + 1)];
}

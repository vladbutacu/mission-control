export function isNewerAgentKitVersion(candidate: string, current: string): boolean {
  const pattern = /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/;
  if (!pattern.test(candidate) || !pattern.test(current)) return false;
  const next = candidate.split(".").map(Number);
  const installed = current.split(".").map(Number);
  for (let index = 0; index < next.length; index++) {
    if (next[index] !== installed[index]) return next[index]! > installed[index]!;
  }
  return false;
}

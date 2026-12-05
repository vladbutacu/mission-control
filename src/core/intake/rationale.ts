const SEPARATOR = "\n\n---\nIntake rationale: ";

/** The stored task description: the request, then the intake agent's reason for choosing the workflow. */
export function joinIntakeRationale(description: string, rationale: string): string {
  return `${description}${SEPARATOR}${rationale}`;
}

/** Splits a stored description back into the request and the rationale. Descriptions without a rationale pass through. */
export function splitIntakeRationale(description: string): { request: string; rationale: string | null } {
  const at = description.lastIndexOf(SEPARATOR);
  if (at < 0) return { request: description.trim(), rationale: null };
  return {
    request: description.slice(0, at).trim(),
    rationale: description.slice(at + SEPARATOR.length).trim() || null
  };
}

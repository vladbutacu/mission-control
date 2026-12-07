/** Keep the failing assertion visible even when setup warnings exhaust the output budget. */
export function failureExcerpt(output: string, limit: number): string {
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\u001b\[[0-9;]*m/g, "").trim();
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const failure = text.search(/^[ \t]*(?:FAIL(?:ED)?\b|--- FAIL:|Failures:|Traceback \(|error\[)/im);
  const error = failure >= 0 ? failure : text.search(/^[ \t]*(?:[\w.]*Error:|fatal:|error:|× |✗ |panic:)/im);
  if (error >= 0) return text.slice(error, error + limit).trim();
  const split = Math.floor(limit / 4);
  return (text.slice(0, split) + "\n…\n" + text.slice(-Math.max(1, limit - split - 3))).slice(0, limit);
}

export function needsCheckLog(reason: string): boolean {
  return reason.length >= 4000 && !reason.includes("\n\n---\n\n") && /^### /m.test(reason);
}

export function checkDiagnostic(reason: string, log?: string | null): string {
  const header = /^### (.+)\nExit code: (-?\d+)\nCommand: (.+)\n\n/m.exec(reason);
  if (!header) return reason.slice(0, 4000);
  const stored = reason.slice(header.index + header[0].length);
  const marker = `\n[check] ${header[1]}: ${header[3]}\n`;
  const start = log?.lastIndexOf(marker) ?? -1;
  const output = log && start >= 0 ? log.slice(start + marker.length).split("\n[check] ", 1)[0] : undefined;
  const title = `${header[1]} · ${header[3]} (exit ${header[2]})\n\n`;
  return title + failureExcerpt(output || stored, 4000 - title.length);
}

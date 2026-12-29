export interface ExecutionContract {
  version: 1;
  criteria: { id: string; description: string }[];
  allowedPaths: string[];
  protectedPaths: string[];
  verification: string[];
  exceptions: { path: string; reason: string }[];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid execution contract.");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) throw new Error("Contract entries must be nonempty trimmed text.");
  return value;
}

function safePath(value: unknown): string {
  const path = text(value);
  const base = path.endsWith("/**") ? path.slice(0, -3) : path;
  if (!base || base.includes("\\") || base.includes("\0") || base.includes("*") ||
      base.split("/").some(part => !part || part === "." || part === ".." || part === ".git") ||
      /^[A-Za-z]:/.test(base)) throw new Error("Contract paths must be repository-relative files or directories ending in /**.");
  return path;
}

function list<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error("Invalid execution contract list.");
  return value.map(parse);
}

export function parseExecutionContract(value: unknown): ExecutionContract {
  const input = record(value);
  if (input["version"] !== 1) throw new Error("Unsupported execution contract version.");
  const criteria = list(input["criteria"], item => {
    const entry = record(item);
    const id = text(entry["id"]);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid criterion ID.");
    return { id, description: text(entry["description"]) };
  });
  const allowedPaths = list(input["allowedPaths"], safePath);
  const protectedPaths = list(input["protectedPaths"], safePath);
  const verification = list(input["verification"], text);
  const exceptions = list(input["exceptions"], item => {
    const entry = record(item);
    return { path: safePath(entry["path"]), reason: text(entry["reason"]) };
  });
  if (!criteria.length || new Set(criteria.map(c => c.id)).size !== criteria.length ||
      !allowedPaths.length || !verification.length) throw new Error("Contract requires unique criteria, allowed paths and verification.");
  return { version: 1, criteria, allowedPaths, protectedPaths, verification, exceptions };
}

function matches(rule: string, file: string): boolean {
  return rule.endsWith("/**") ? file.startsWith(rule.slice(0, -2)) : rule === file;
}

export function checkContractPaths(contract: ExecutionContract, files: string[]): string[] {
  return files.filter(file => {
    try { if (safePath(file) !== file || file.endsWith("/**")) return true; } catch { return true; }
    if (contract.exceptions.some(e => matches(e.path, file))) return false;
    return contract.protectedPaths.some(p => matches(p, file)) || !contract.allowedPaths.some(p => matches(p, file));
  });
}

/** Read-only view of what each CLI tool really has configured. Never persisted. */
export type DetectedStatus =
  | "ok"
  | "not-installed"
  | "broken-install"
  | "needs-login"
  | "read-error"
  | "no-detector";

export interface DetectedProvider {
  id: string;
  label: string;
  host?: string;
  isOverride: boolean;
}

export interface DetectedSource {
  kind: "settings-file" | "process-env" | "tool-config" | "cli-list";
  path?: string;
  /** Key names only, never values. */
  keys?: string[];
}

export interface DetectedModel {
  description?: string;
  id: string;
  displayName?: string;
  provider: string;
  role?: "opus" | "sonnet" | "haiku" | "default" | "small";
  effortLevels?: string[];
  verification: "verified" | "unverified" | "unknown";
  verifiedBy: "tool-list" | "config" | "template";
  inPoolId?: string;
}

export interface DetectedTool {
  toolId: string;
  status: DetectedStatus;
  command?: { path: string; version?: string };
  provider: DetectedProvider;
  sources: DetectedSource[];
  models: DetectedModel[];
  /** Saved pool ids of this tool that do not fit an overridden provider. */
  supersededPoolIds: string[];
  scannedAt: string;
  error?: string;
}

/** What a reader returns; the orchestrator adds toolId, command and scannedAt. */
export type ReaderResult = Pick<DetectedTool, "status" | "provider" | "sources" | "models"> & { error?: string };

export interface DetectContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Open project directory; its `.claude/settings*.json` override the user's. */
  projectDir?: string;
  /** Resolved binary path of the tool being read. */
  command: string;
  /** Run an argv list without a shell; rejects on timeout or non-zero exit. */
  run: (command: string, args: string[], timeoutMs?: number, cwd?: string) => Promise<string>;
  /** Existing Codex `model/list` source, injected so tests never spawn Codex. */
  fetchCodexModels: (command: string) => Promise<unknown>;
}

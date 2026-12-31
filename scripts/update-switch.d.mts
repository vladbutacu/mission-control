export function switchJournal(root: string): string;
export function recoverSwitch(file: string, installation: string): void;
export function finishSwitch(file: string, installation: string): boolean | undefined;
export function completeStartup(file: string, installation: string, version: string | null,
  remove?: (path: string, options: { recursive: boolean; force: boolean }) => void): boolean | null;
export function switchDiagnostic(file: string, installation: string): "retired_cleanup_failed" | "switch_pending" | null;
export function switchInstallation(options: {
  installation: string;
  candidate: string;
  journalPath: string;
  target?: string;
}): void;
export function markStartup(file: string, installation: string): void;
export function finishSwitch(file: string, installation: string): boolean | undefined;

export function repairForward(file: string, installation: string, candidate: string, target: string): void;
export function restoreForward(file: string, installation: string, candidate: string, target: string): void;

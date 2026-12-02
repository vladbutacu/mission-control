import path from "node:path";

import { createStateBackup, restoreStateBackup } from "../core/backup/archive.ts";

const USAGE = "Usage: mission-control backup create <archive.mcbk> | backup restore <archive.mcbk> <fresh-state-root>";

/** Execute the local backup CLI command and return its operator-facing result. */
export async function runBackupCommand(args: readonly string[], stateRoot: string): Promise<string> {
  const [action, archiveArgument, targetArgument, extra] = args;
  if (extra !== undefined) throw new Error(USAGE);
  if (action === "create" && archiveArgument) {
    const archivePath = path.resolve(archiveArgument);
    const manifest = await createStateBackup(stateRoot, archivePath);
    return [
      `Created verified state backup: ${archivePath}`,
      `${manifest.files.length} files, ${manifest.files.reduce((sum, item) => sum + item.size, 0)} bytes.`,
      "Connector credentials and external repositories are excluded. Reauthorize connectors and reattach repositories after restore."
    ].join("\n");
  }
  if (action === "restore" && archiveArgument && targetArgument) {
    const archivePath = path.resolve(archiveArgument);
    const targetRoot = path.resolve(targetArgument);
    const manifest = await restoreStateBackup(archivePath, targetRoot);
    return [
      `Restored verified state backup to: ${targetRoot}`,
      `${manifest.files.length} files verified. In-flight tasks and automatic jobs were paused for operator reconciliation.`,
      "Connector credentials and external repositories are excluded. Reauthorize connectors and reattach repositories before resuming work."
    ].join("\n");
  }
  throw new Error(USAGE);
}

import path from "node:path";

import { legacyArchive } from "../core/backup/legacy.ts";
import { createStateBackup, restoreStateBackup } from "../core/backup/archive.ts";

const USAGE = "Usage: mission-control backup create <archive.mcbk> | backup restore <archive.mcbk> <fresh-state-root> [--without-project-notes]";

/** Execute the local backup CLI command and return its operator-facing result. */
export async function runBackupCommand(args: readonly string[], stateRoot: string): Promise<string> {
  const [action, archiveArgument, targetArgument, extra] = args;
  const omitNotes = action === "restore" && extra === "--without-project-notes";
  if (args.length > 4 || (extra !== undefined && !omitNotes)) throw new Error(USAGE);
  if (action === "create" && archiveArgument && !targetArgument) {
    const archivePath = path.resolve(archiveArgument);
    const manifest = await createStateBackup(stateRoot, archivePath);
    return [
      `Created verified state backup: ${archivePath}`,
      `${manifest.files.length} files, ${manifest.files.reduce((sum, item) => sum + item.size, 0)} bytes.`,
      legacyArchive(manifest) ? "This archive contains plaintext legacy state. Keep it private and run memory upgrade after restore." :
      "Project notes require the original enrollment and unchanged notes. Use --without-project-notes to recover other state with projects paused.",
      "Connector credentials and external repositories are excluded. Reauthorize connectors and reattach repositories after restore."
    ].join("\n");
  }
  if (action === "restore" && archiveArgument && targetArgument) {
    const archivePath = path.resolve(archiveArgument);
    const targetRoot = path.resolve(targetArgument);
    const manifest = await restoreStateBackup(archivePath, targetRoot, omitNotes ? { withoutProjectNotes: true } : stateRoot);
    return [
      `Restored verified state backup to: ${targetRoot}`,
      `${manifest.files.length} files verified. In-flight tasks and automatic jobs were paused for operator reconciliation.`,
      ...(!omitNotes && legacyArchive(manifest) ? ["Run mission-control memory upgrade against the restored root before startup."] : []),
      ...(omitNotes ? ["Project notes were omitted. Review paused projects before reactivating them."] : []),
      "For pending ClickUp comments, run mission-control jobs inspect clickup-ticket-sync.",
      "Connector credentials and external repositories are excluded. Reauthorize connectors and reattach repositories before resuming work."
    ].join("\n");
  }
  throw new Error(USAGE);
}

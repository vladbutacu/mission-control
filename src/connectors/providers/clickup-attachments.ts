import { findAttachmentBySourceKey, saveRemoteAttachment } from "../../core/attachments/store.ts";
import { getTask, updateTask } from "../../core/tasks/store.ts";
import type { HarnessAttachment } from "../../core/types.ts";
import { isClickUpApiUrl, listClickUpTaskAttachments, type ClickUpAttachment } from "./clickup-client.ts";

/**
 * Detect ClickUp attachments on a source task and persist them locally.
 * Idempotent across syncs: each attachment is keyed `clickup:<taskId>:<attId>`,
 * so repeats resolve to the existing record without re-downloading. Downloads are
 * best-effort; an unreachable, oversize, or unreadable file is skipped rather
 * than failing the whole sync. Never throws.
 *
 * The operator token is attached only when the download URL is the verified
 * ClickUp API origin; signed/public attachment links are fetched without it so
 * the token cannot leak to a non-API host.
 */
export async function importClickUpAttachments(
  root: string,
  options: { token: string; fetchImpl?: typeof fetch },
  clickUpTaskId: string
): Promise<HarnessAttachment[]> {
  let remote: ClickUpAttachment[];
  try {
    remote = await listClickUpTaskAttachments({
      token: options.token,
      taskId: clickUpTaskId,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
    });
  } catch {
    return [];
  }

  const imported: HarnessAttachment[] = [];
  for (const attachment of remote) {
    if (!attachment.url) continue;
    const sourceKey = `clickup:${clickUpTaskId}:${attachment.id}`;
    const existing = await findAttachmentBySourceKey(root, sourceKey);
    if (existing) {
      imported.push(existing);
      continue;
    }
    try {
      const fetchImpl = options.fetchImpl ?? fetch;
      // Forward the token only to the verified ClickUp API origin; attachment
      // URLs are usually signed/public links on other hosts.
      const response = await fetchImpl(
        attachment.url,
        isClickUpApiUrl(attachment.url) ? { headers: { Authorization: options.token } } : undefined
      );
      if (!response.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      const filename =
        attachment.title ||
        (attachment.extension ? `${attachment.id}.${attachment.extension}` : attachment.id);
      imported.push(
        await saveRemoteAttachment(root, {
          filename,
          bytes,
          sourceUrl: attachment.url,
          sourceKey,
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {})
        })
      );
    } catch {
      // Oversize, unreachable, or unreadable: skip this attachment, keep syncing.
    }
  }
  return imported;
}

/** Import attachments for an already-managed task and append any not yet stored on
 * it. Dedup is two-layer: `importClickUpAttachments` skips re-downloading known
 * source keys, and this append skips ids already present on the task. A mapping
 * whose local task has been deleted is skipped (not downloaded into, not updated)
 * so one stale mapping cannot fail the whole sync. */
export async function syncTaskAttachments(
  root: string,
  options: { token: string; fetchImpl?: typeof fetch },
  clickUpTaskId: string,
  harnessTaskId: string
): Promise<void> {
  const task = await getTask(root, harnessTaskId);
  if (!task) return;
  const imported = await importClickUpAttachments(root, options, clickUpTaskId);
  if (imported.length === 0) return;
  const present = new Set((task.attachments ?? []).map((attachment) => attachment.id));
  const fresh = imported.filter((attachment) => !present.has(attachment.id));
  if (fresh.length === 0) return;
  await updateTask(root, harnessTaskId, (current) => ({
    ...current,
    attachments: [...(current.attachments ?? []), ...fresh],
    updatedAt: new Date().toISOString()
  }));
}

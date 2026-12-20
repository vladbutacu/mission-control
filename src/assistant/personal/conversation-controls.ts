import type { IncomingMessage } from "node:http";
import type { Control } from "../service/conversations.ts";
import { viewerInput } from "../service/viewer-input.ts";

export async function control(req: IncomingMessage, evidence: (ref: string) => Promise<string | undefined>): Promise<Control | undefined> {
  const body = await viewerInput(req).catch(() => undefined);
  if (!body || typeof body.id !== "string" || !Number.isSafeInteger(body.revision)) return;
  const { id, revision, target, targetRevision, draft, position, draftRevision, title } = body;
  const action = req.url?.slice("/v1/chat/".length);
  if (action === "new") return { id, revision, action };
  if (action === "draft") {
    if (typeof draft !== "string" || draft.length > 8192 || !Number.isSafeInteger(draftRevision) ||
      !Number.isSafeInteger(position) || position < -1) return;
    const pending = body.pendingDraft;
    if (pending !== undefined && (typeof pending !== "string" || pending.length > 8192)) return;
    return { id, revision, action, draft, position, draftRevision, ...(pending !== undefined && { pendingDraft: pending }) };
  }
  if (typeof target !== "string") return;
  if (action === "select" || action === "version") return { id, revision, action, target };
  if (action === "discuss") {
    const hash = await evidence(target);
    if (hash) return { id, revision, action, target, evidence: hash };
    return;
  }
  if (!Number.isSafeInteger(targetRevision)) return;
  if (action === "delete" && Number.isSafeInteger(body.targetDraftRevision)) {
    return { id, revision, action, target, targetRevision, targetDraftRevision: body.targetDraftRevision };
  }
  if (action === "rename" && typeof title === "string" && title.trim() && title.length <= 120 && !/\p{Cc}/u.test(title)) {
    return { id, revision, action, target, targetRevision, title: title.trim() };
  }
}

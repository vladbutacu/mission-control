import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { knowledgeAccess } from "../project-knowledge.ts";
import type { KnowledgeCommand } from "../../shared/assistant-knowledge.ts";
import type { Discussion } from "../service/discussion.ts";
import { viewerInput } from "../service/viewer-input.ts";

export function knowledgeSession(access: ReturnType<typeof knowledgeAccess>) {
  type Pending = { token: string; value: Awaited<ReturnType<typeof access.preview>> | Awaited<ReturnType<typeof access.previewCorrection>>; expires: number };
  const pending = new WeakMap<Discussion, Pending>();
  async function handle(session: Discussion, req: IncomingMessage, valid: () => boolean, changed: () => void,
    finish: (status: number, body?: unknown) => void) {
    const input = await viewerInput(req).catch(() => null) as KnowledgeCommand | null;
    if (!input || typeof input !== "object" || !valid()) return finish(409);
    if (input.action === "preview" && typeof input.projectId === "string" && ["read", "write"].includes(input.mode)) {
      const value = await access.preview(input.projectId, input.mode);
      if (!valid()) return finish(409);
      const token = randomBytes(32).toString("base64url");
      pending.set(session, { token, value, expires: Date.now() + 30000 });
      return finish(200, { ref: token, projectId: value.ref, name: value.name, destination: value.destination, fields: value.fields, mode: value.mode });
    }
    if (input.action === "correction-preview" && input.correction && typeof input.correction === "object") {
      const value = await access.previewCorrection(input.correction);
      if (!valid()) return finish(409);
      const token = randomBytes(32).toString("base64url");
      pending.set(session, { token, value, expires: Date.now() + 30000 });
      return finish(200, { ref: token, title: value.title, previous: value.previous, body: value.body, reason: value.reason });
    }
    if (input.action === "confirm" || input.action === "correction-confirm") {
      const p = pending.get(session);
      pending.delete(session);
      if (!p || p.token !== input.ref || p.expires <= Date.now()) return finish(409);
      if (input.action === "confirm" && "mode" in p.value) await access.confirm(p.value, valid);
      else if (input.action === "correction-confirm" && "correction" in p.value) await access.confirmCorrection(p.value, valid);
      else return finish(409);
    } else if (input.action === "revoke" && typeof input.projectId === "string" && ["read", "write"].includes(input.mode)) {
      await access.revoke(input.projectId, input.mode, valid);
    } else if (input.action === "flag" && typeof input.projectId === "string" && typeof input.source === "string" && typeof input.reason === "string") {
      await access.flag(input.projectId, input.source, input.reason, valid);
      return finish(204);
    } else return finish(422);
    changed();
    return finish(204);
  }
  return { handle };
}

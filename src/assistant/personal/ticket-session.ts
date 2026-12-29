import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Discussion } from "../service/discussion.ts";
import { viewerInput } from "../service/viewer-input.ts";
import { ticketHandoff } from "./ticket-handoff.ts";
import type { TicketCommand } from "../../shared/assistant-tickets.ts";

export function ticketSession(root: string, store: Parameters<typeof ticketHandoff>[1], dashboard: string) {
  const service = ticketHandoff(root, store, dashboard);
  const grants = new WeakMap<Discussion, { ref: string; preview: Awaited<ReturnType<typeof service.previewGrant>>; expires: number }>();
  async function handle(session: Discussion, req: IncomingMessage, valid: () => boolean,
    finish: (status: number, body?: unknown) => void) {
    const input = await viewerInput(req).catch(() => null) as TicketCommand | null;
    if (!input || typeof input !== "object" || Array.isArray(input) || !valid()) return finish(422);
    const keys = Object.keys(input).sort().join(",");
    if (input.action === "origin-links") {
      if (keys === "action,chatId" && input.chatId === session.selected && typeof input.chatId === "string")
        return finish(200, await service.originLinks("chat:" + input.chatId));
      if (keys === "action,inboxRef" && typeof input.inboxRef === "string" && session.topics?.has(input.inboxRef))
        return finish(200, await service.originLinks("inbox:" + input.inboxRef));
      return finish(409);
    }
    if (input.action === "settings" && keys === "action") return finish(200, await service.settings());
    if (input.action === "links" && keys === "action") return finish(200, await service.links());
    if (input.action === "recoveries" && keys === "action") return finish(200, await service.recoveries());
    if ((input.action === "grant-preview" || input.action === "revoke") && keys === "action,projectId" &&
        typeof input.projectId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(input.projectId)) {
      if (input.action === "revoke") {
        await service.revoke(input.projectId, valid);
        return finish(204);
      }
      const preview = await service.previewGrant(input.projectId);
      if (!valid()) return finish(409);
      const ref = randomUUID();
      grants.set(session, { ref, preview, expires: Date.now() + 30000 });
      return finish(200, { ref, name: preview.name });
    }
    if (input.action === "grant" && keys === "action,ref") {
      const held = grants.get(session);
      grants.delete(session);
      if (!held || held.ref !== input.ref || held.expires <= Date.now()) return finish(409);
      await service.grant(held.preview, valid);
      return finish(204);
    }
    if (input.action === "preview" && keys === "action,draft") {
      const result = await service.preview(input.draft);
      return valid() ? finish(200, result) : finish(409);
    }
    if (input.action === "confirm" && (keys === "action,ref,retain" || keys === "action,inboxRef,ref,retain" || keys === "action,chatId,ref,retain") &&
        typeof input.ref === "string" && typeof input.retain === "boolean") {
      let origin: string | undefined;
      if (input.inboxRef !== undefined) {
        if (typeof input.inboxRef !== "string" || !session.topics?.has(input.inboxRef)) return finish(409);
        origin = "inbox:" + input.inboxRef;
      } else if (input.chatId !== undefined) {
        if (typeof input.chatId !== "string" || input.chatId !== session.selected) return finish(409);
        origin = "chat:" + input.chatId;
      }
      const link = await service.confirm(input.ref, { retain: input.retain, ...(origin && { origin }) }, valid);
      return valid() ? finish(200, link) : finish(409);
    }
    return finish(422);
  }
  return { handle };
}

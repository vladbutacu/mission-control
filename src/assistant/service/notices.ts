import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Delivery } from "./memory/attention.ts";
import type { ViewerSnapshot } from "./protocol.ts";
import type { startAdvisoryService } from "./supervisor.ts";

export type NoticeSession = { stream?: ServerResponse; client?: string; windows?: Map<string, string> };

export function projectNotices(session: NoticeSession, snapshot: ViewerSnapshot) {
  const prior = new Map(Array.from(session.windows ?? [], ([token, ref]) => [ref, token]));
  const current = new Map<string, string>();
  const notices = snapshot.notices?.map(notice => {
    const ref = prior.get(notice.ref) ?? randomBytes(24).toString("base64url");
    current.set(ref, notice.ref);
    return { ...notice, ref };
  });
  session.windows = current;
  return notices ? { ...snapshot, notices } : snapshot;
}

export async function noticeControl(deliver: Awaited<ReturnType<typeof startAdvisoryService>>["deliver"],
  session: NoticeSession, request: IncomingMessage, valid: () => boolean,
  finish: (status: number, data?: unknown) => void, refresh: () => void) {
  const { stream, client } = session;
  const headers = request.headersDistinct;
  const refs = headers["x-notice"];
  const permissions = headers["x-permission"];
  const step = request.url?.slice("/v1/notices/".length);
  const permission = permissions?.[0];
  if (refs?.length !== 1 || !refs[0] || permissions?.length !== 1 ||
      Object.keys(headers).some(name => name.startsWith("x-") && name !== "x-notice" && name !== "x-permission") ||
      (step !== "attempt" && step !== "receive" && step !== "present" && step !== "acknowledge") ||
      (permission !== "granted" && permission !== "default" && permission !== "denied" && permission !== "unavailable")) {
    return finish(422);
  }
  const token = refs[0];
  const ref = session.windows?.get(token);
  if (!ref || !client || !stream) return finish(403);
  const current = () => valid() && !stream.destroyed && session.stream === stream &&
    session.client === client && session.windows?.get(token) === ref;
  if (!current()) return finish(409);
  const input: Delivery = { step, permission, client, ref };
  const validFor = await deliver(input, current);
  if (!validFor || !current()) return finish(409);
  finish(200, { validFor });
  if (step === "present" || step === "acknowledge") refresh();
}
